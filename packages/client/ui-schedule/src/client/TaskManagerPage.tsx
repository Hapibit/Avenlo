/** Cross-session retained reminders with local search and selection. */
import { useEffect, useMemo, useRef, useState } from 'react'
import clsx from 'clsx'
import {
  Button, IconClockOutlineRegular, IconCloseOutlineRegular, IconPlusOutlineRegular,
  IconSearchOutlineRegular, IconTriangleRightFillRegular, Input,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { RemoteResult } from '@deepseek-ai/dsh-api-remotes/client'
import type {
  ScheduleCatalogEntry, ScheduleId, ScheduleRemoteCreateRequest, ScheduleRemoteCreateResult,
} from '@deepseek-ai/dsh-schedule/client'
import type { CatalogSnapshot } from './catalog-source.ts'
import { CatalogFeedback } from './CatalogFeedback.tsx'
import { CreateTaskModal } from './CreateTaskModal.tsx'
import { TaskDetail, useTaskDetail, type TaskDetailInjected } from './TaskDetail.tsx'
import { useRelativeClock } from './relative-clock.ts'
import { formatScheduleFrequency, nextRunParts, taskName, zoneLabel } from './schedule-format.ts'
import type { FrequencyZone } from './schedule-format.ts'
import type { TaskManagerKey } from './task-manager-locales.ts'
import css from './TaskManagerPage.module.css'

/** Injected catalog and task actions for the management page. */
export interface TaskManagerInjected extends TaskDetailInjected {
  /** Host task catalog with its query and deletion state. */
  readonly hooks: { readonly catalog: HostObservable<CatalogSnapshot<ScheduleCatalogEntry>> }
  /**
   * Create a new task directly from the management page's modal form and refresh the catalog.
   */
  readonly onCreateTask?: (request: ScheduleRemoteCreateRequest) => Promise<RemoteResult<ScheduleRemoteCreateResult>>
  /**
   * Legacy fallback to start a new Session when `onCreateTask` is not provided.
   */
  readonly onNewTask: () => void
}

/** Root-scoped task catalog props derived from the framework and injected actions. */
export type TaskManagerPageProps = PropsRuntime<'main'>
  & InjectFace<TaskManagerInjected>
  & PropsLocale<'schedule.manager'>

type StatusFilter = 'all' | ScheduleCatalogEntry['status']

/**
 * Render retained tasks with authoritative deletion and timing-only edits.
 * @param props - framework catalog snapshot, localized copy, and action callbacks.
 * @returns the searchable task list beside the selected task's detail.
 */
export function TaskManagerPage(props: TaskManagerPageProps) {
  const { useCatalog, useWorkspaces, onCreateTask, onNewTask, onToggleStatus, onRunNow, onRetry, t } = props
  const catalog = useCatalog(snapshot => snapshot)
  const workspaces = useWorkspaces(snapshot => snapshot.items)
  const { records, status } = catalog
  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [selectedId, setSelectedId] = useState<ScheduleId | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [togglingIds, setTogglingIds] = useState<ReadonlySet<ScheduleId>>(() => new Set())
  const [runningIds, setRunningIds] = useState<ReadonlySet<ScheduleId>>(() => new Set())
  const [rowNotice, setRowNotice] = useState<{
    readonly id: ScheduleId
    readonly kind: 'ok' | 'error'
    readonly key: TaskManagerKey
  } | null>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  // The rows state how long remains, so they read the shared ticking clock
  // rather than a value sampled at mount: a catalog refresh can move the target
  // this text describes.
  const now = useRelativeClock()
  const detail = useTaskDetail(props, catalog, selectedId ?? undefined)
  const { record: catalogRecord, task: selected, id: detailId, confirmId, setConfirmId, setTab } = detail
  const rowRef = useRef<HTMLButtonElement | null>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const confirming = records.find(record => record.id === confirmId)
  const rows = useMemo(() => {
    const query = search.trim().toLowerCase()
    return records.filter(record => (
      (statusFilter === 'all' || record.status === statusFilter)
      && (record.prompt.toLowerCase().includes(query)
        || record.sessionId.toLowerCase().includes(query)
        || taskName(record).toLowerCase().includes(query))
    )).toSorted((left, right) =>
      Date.parse(left.scheduledAt) - Date.parse(right.scheduledAt))
  }, [records, search, statusFilter])

  // An inactive-only filter is its own empty state: no task is inactive, rather than no task matched.
  const emptyTitle = statusFilter === 'inactive' && search.trim() === ''
    ? 'list.emptyInactive'
    : records.length === 0 ? 'list.empty' : 'list.noMatches'
  // The list's frequency line omits a rule zone equal to the host's and otherwise
  // names it, the same way the detail's Repeat row does.
  const systemZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const frequencyZone: FrequencyZone = { system: systemZone, label: zone => zoneLabel(zone, t) }
  const frequency = (record: ScheduleCatalogEntry): string => formatScheduleFrequency(record, t, frequencyZone)

  useEffect(() => {
    // The detail focuses its own panel; with nothing selected, focus returns
    // to the row that opened it, or to the page heading once that row is gone.
    if (selectedId !== null) return
    if (rowRef.current !== null) {
      const target = rowRef.current.isConnected ? rowRef.current : headingRef.current
      target?.focus()
      rowRef.current = null
    }
  }, [selectedId])

  useEffect(() => {
    if (status !== 'ready') return
    if (selectedId !== null && selected === undefined) setSelectedId(null)
    if (confirmId !== null && confirming === undefined) setConfirmId(null)
  }, [status, selectedId, selected, confirmId, confirming])

  const closeDetails = (): void => {
    setSelectedId(null)
  }

  const triggerCreate = (): void => {
    if (onCreateTask !== undefined) {
      setCreateOpen(true)
      return
    }
    onNewTask()
  }

  const handleRowToggle = async (record: ScheduleCatalogEntry): Promise<void> => {
    if (onToggleStatus === undefined || togglingIds.has(record.id)) return
    const nextActive = record.status !== 'active'
    setTogglingIds(current => new Set(current).add(record.id))
    setRowNotice(current => (current?.id === record.id ? null : current))
    try {
      const result = await onToggleStatus(record, nextActive)
      if (!mounted.current) return
      if (!result.ok || !result.value.updated) {
        const key: TaskManagerKey = result.ok && !result.value.updated && result.value.code === 'not_future'
          ? 'action.toggle.notFuture'
          : 'action.toggle.failed'
        setRowNotice({ id: record.id, kind: 'error', key })
      }
    } catch {
      if (mounted.current) setRowNotice({ id: record.id, kind: 'error', key: 'action.toggle.failed' })
    } finally {
      if (mounted.current) {
        setTogglingIds((current) => {
          const next = new Set(current)
          next.delete(record.id)
          return next
        })
      }
    }
  }

  const handleRowRunNow = async (record: ScheduleCatalogEntry): Promise<void> => {
    if (onRunNow === undefined || runningIds.has(record.id)) return
    setRunningIds(current => new Set(current).add(record.id))
    setRowNotice(current => (current?.id === record.id ? null : current))
    try {
      const result = await onRunNow(record)
      if (!mounted.current) return
      if (!result.ok) {
        setRowNotice({ id: record.id, kind: 'error', key: 'action.runNow.failed' })
      } else if (!result.value.ran) {
        const key: TaskManagerKey = result.value.code === 'session_unavailable'
          ? 'action.runNow.sessionUnavailable'
          : 'action.runNow.failed'
        setRowNotice({ id: record.id, kind: 'error', key })
      } else {
        setRowNotice({ id: record.id, kind: 'ok', key: 'action.runNow.done' })
      }
    } catch {
      if (mounted.current) setRowNotice({ id: record.id, kind: 'error', key: 'action.runNow.failed' })
    } finally {
      if (mounted.current) {
        setRunningIds((current) => {
          const next = new Set(current)
          next.delete(record.id)
          return next
        })
      }
    }
  }

  return (
    <section
      className={clsx(css.page, selected !== undefined && css.hasDetails)}
      aria-label={t('title')}
      data-testid="task-manager-page"
      onKeyDown={(event) => {
        // A dropdown that closed on this Escape has already consumed the key: the
        // Menu primitive closes from the document capture phase and calls
        // preventDefault there, before React dispatches this handler.
        if (event.key !== 'Escape' || event.defaultPrevented || createOpen || confirmId !== null || selectedId === null) return
        event.preventDefault()
        event.stopPropagation()
        closeDetails()
      }}
    >
      <div className={css.listPane}>
        <div className={css.pageScroll}>
          <div className={css.pageContent}>
            <div className={css.pageHeading}>
              <h1 ref={headingRef} tabIndex={-1}>{t('title')}</h1>
              {!(status === 'ready' && rows.length === 0) && (
                <div className={css.creationActions}>
                  <Button variant="primary" size="sm" className={css.newButton} icon={<IconPlusOutlineRegular size={13} />} onClick={triggerCreate}>{t('new.action')}</Button>
                </div>
              )}
            </div>
            <div className={css.filters}>
              <div className={css.filterTabs} role="group" aria-label={t('statusFilter.label')}>
                {(['all', 'active', 'inactive'] as const).map(value => (
                  <button
                    key={value}
                    type="button"
                    className={clsx(css.filterTab, statusFilter === value && css.filterTabActive)}
                    aria-pressed={statusFilter === value}
                    onClick={() => { setStatusFilter(value) }}
                  >
                    {t(value === 'all' ? 'statusFilter.all' : `status.${value}`)}
                  </button>
                ))}
              </div>
            </div>
            <div className={css.searchField}>
              <Input
                type="search"
                icon={<IconSearchOutlineRegular />}
                aria-label={t('search.label')}
                placeholder={t('search.placeholder')}
                value={search}
                onChange={(event) => { setSearch(event.target.value) }}
              />
              {search !== '' && <Button size="sm" className={css.searchClear} aria-label={t('search.clear')} onClick={() => { setSearch('') }}>
                <IconCloseOutlineRegular />
              </Button>}
            </div>
            <div className={css.list}>
              {selected === undefined && <CatalogFeedback status={status} populated={rows.length > 0} onRetry={onRetry} t={t} />}
              {status === 'ready' && rows.length === 0 && <div className={css.empty} role="status">
                <IconClockOutlineRegular size={24} className={css.emptyGlyph} />
                <h2>{t(emptyTitle)}</h2>
                <Button variant="primary" className={css.emptyAction} icon={<IconPlusOutlineRegular size={14} />} onClick={triggerCreate}>
                  {t('empty.action')}
                </Button>
              </div>}
              <ul className={css.listRows} aria-label={t('list.label')} aria-busy={status === 'loading'}>
                {rows.map((record) => {
                  // One pair per row: the same absolute stamp and distance reach
                  // both halves, from one formatting call.
                  const nextRun = nextRunParts(record.scheduledAt, t('time.locale'), now, t)
                  const name = taskName(record)
                  const canToggle = record.status === 'active' || record.paused === true
                  const rowBusy = catalog.deleting.includes(record.id) || status === 'loading'
                  const rowToggling = togglingIds.has(record.id)
                  const rowRunning = runningIds.has(record.id)
                  const feedback = rowNotice?.id === record.id ? rowNotice : null
                  return (
                    <li key={record.id} className={css.listRowItem}>
                      <Button
                        className={clsx(css.row, selectedId === record.id && css.selectedRow,
                          record.status === 'inactive' && css.endedRow)}
                        aria-label={name}
                        aria-describedby={`${detailId}-metadata-${record.id}`}
                        aria-expanded={selectedId === record.id}
                        aria-controls={selectedId === record.id ? detailId : undefined}
                        onClick={(event) => {
                          rowRef.current = event.currentTarget
                          setSelectedId(record.id)
                          setTab('rule')
                        }}
                      >
                        <IconClockOutlineRegular className={css.rowGlyph} />
                        <span className={css.rowContent}>
                          <span className={css.rowTitle}>{name}</span>
                          <span className={css.rowSummary} id={`${detailId}-metadata-${record.id}`}>
                            {record.status === 'inactive'
                              && <span className={css.metadata}>{t(record.paused === true ? 'status.paused' : 'status.inactive')}</span>}
                            <span className={css.metadata}>{frequency(record)}</span>
                            {record.status === 'active' && <span className={css.metadata}>
                              {t('list.nextPrefix')}<time dateTime={record.scheduledAt}>
                                {nextRun.absolute}
                              </time>
                              {' '}<span className={css.nextRunRelative}>{nextRun.relative}</span>
                            </span>}
                          </span>
                          {feedback !== null && (
                            <span
                              className={feedback.kind === 'error' ? css.rowFeedbackError : css.rowFeedbackOk}
                              role={feedback.kind === 'error' ? 'alert' : 'status'}
                            >
                              {t(feedback.key)}
                            </span>
                          )}
                        </span>
                      </Button>
                      {(onToggleStatus !== undefined || onRunNow !== undefined) && (
                        <div className={css.rowQuickActions}>
                          {onRunNow !== undefined && (
                            <button
                              type="button"
                              className={css.rowRunButton}
                              aria-label={t('action.runNow.aria', { title: name })}
                              title={t('action.runNow')}
                              disabled={rowBusy || rowRunning}
                              onClick={(event) => {
                                event.stopPropagation()
                                void handleRowRunNow(record)
                              }}
                            >
                              <IconTriangleRightFillRegular size={10} />
                              <span>{t(rowRunning ? 'action.runningNow' : 'action.runNow')}</span>
                            </button>
                          )}
                          {onToggleStatus !== undefined && (
                            <button
                              type="button"
                              role="switch"
                              className={clsx(css.statusSwitch, record.status === 'active' && css.statusSwitchOn)}
                              aria-checked={record.status === 'active'}
                              aria-label={t('action.toggle.aria', { title: name })}
                              title={t(record.status === 'active' ? 'action.pause' : 'action.resume')}
                              disabled={rowBusy || rowToggling || !canToggle}
                              onClick={(event) => {
                                event.stopPropagation()
                                void handleRowToggle(record)
                              }}
                            >
                              <span className={css.statusSwitchThumb} aria-hidden="true" />
                            </button>
                          )}
                        </div>
                      )}
                    </li>
                  )
                })}
              </ul>
            </div>
          </div>
        </div>
      </div>
      {selected !== undefined && <TaskDetail
        {...detail.props}
        task={selected}
        authoritative={catalogRecord !== undefined}
        onDeleted={closeDetails}
        onClose={closeDetails}
      />}
      {onCreateTask !== undefined && (
        <CreateTaskModal
          open={createOpen}
          workspaces={workspaces}
          onClose={() => { setCreateOpen(false) }}
          onCreateTask={onCreateTask}
          onCreated={(entry) => {
            setSelectedId(entry.id)
            setTab('rule')
          }}
          t={t}
        />
      )}
    </section>
  )
}
