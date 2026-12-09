/** Visual desktop file organizer history ledger with status/search filtering and reveal/refile/undo actions. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { PetOrganizedEntry } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { NS, PetKey } from './locales.ts'
import { PetSelectMenu } from './PetSelectMenu.tsx'
import type { PetOrganizedEntryStatusFilter, PetPageInjected } from './types.ts'
import css from './PetPage.module.css'

const DEFAULT_LEDGER_LIMIT = 50

const STATUS_FILTER_ITEMS: readonly {
  readonly status: PetOrganizedEntryStatusFilter
  readonly labelKey: PetKey
}[] = [
  { status: 'all', labelKey: 'organizerLedgerFilterAll' },
  { status: 'moved', labelKey: 'organizerLedgerFilterMoved' },
  { status: 'undone', labelKey: 'organizerLedgerFilterUndone' },
]

type EntryBusyKind = 'reveal' | 'refile' | 'undo'

interface LedgerFeedback {
  readonly tone: 'status' | 'error'
  readonly message: string
}

/** Props consumed by {@link PetOrganizerLedgerSection}. */
export interface PetOrganizerLedgerSectionProps {
  readonly petId: string
  readonly fieldId: string
  readonly ready: boolean
  readonly warehouseDir: string
  readonly t: TranslateNS<typeof NS>
  readonly listOrganizedEntries?: PetPageInjected['listOrganizedEntries'] | undefined
  readonly listOrganizeCategories?: PetPageInjected['listOrganizeCategories'] | undefined
  readonly openOrganizedEntry?: PetPageInjected['openOrganizedEntry'] | undefined
  readonly refileOrganizedEntry?: PetPageInjected['refileOrganizedEntry'] | undefined
  readonly undoOrganizedEntry?: PetPageInjected['undoOrganizedEntry'] | undefined
}

function matchesStatusFilter(
  entry: PetOrganizedEntry,
  filter: PetOrganizedEntryStatusFilter,
): boolean {
  if (filter === 'all') return true
  if (filter === 'undone') return entry.status === 'undone'
  return entry.status !== 'undone'
}

function statusBadgeKey(status: PetOrganizedEntry['status']): PetKey {
  if (status === 'undone') return 'organizerLedgerStatusUndone'
  if (status === 'refiled') return 'organizerLedgerStatusRefiled'
  return 'organizerLedgerStatusMoved'
}

function statusBadgeClass(status: PetOrganizedEntry['status']): string | undefined {
  if (status === 'undone') return css.organizerBadgeSkip
  if (status === 'refiled') return css.organizerBadgeRefiled
  return css.organizerBadgeMove
}

function formatCompactPath(rawPath: string): string {
  const separator = rawPath.includes('\\') ? '\\' : '/'
  const segments = rawPath.split(/[\\/]+/u).filter(part => part.length > 0)
  if (segments.length <= 3 || rawPath.length <= 40) return rawPath
  return `…${separator}${segments.slice(-2).join(separator)}`
}

function formatLedgerTimestamp(timestamp: number): {
  readonly iso: string
  readonly short: string
  readonly full: string
} | null {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return null
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return null
  const iso = date.toISOString()
  const nowYear = new Date().getFullYear()
  const includeYear = date.getFullYear() !== nowYear
  try {
    const short = new Intl.DateTimeFormat(undefined, {
      ...(includeYear ? { year: 'numeric' } : {}),
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(date)
    const full = new Intl.DateTimeFormat(undefined, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(date)
    return { iso, short, full }
  } catch {
    return { iso, short: iso.slice(0, 16).replace('T', ' '), full: iso }
  }
}

function extractErrorDetail(error: unknown): string | undefined {
  if (error instanceof Error) {
    const trimmed = error.message.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }
  if (typeof error === 'string') {
    const trimmed = error.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }
  return undefined
}

/**
 * Renders the visual desktop file organizer history ledger with status filter pills,
 * instant filename/category filtering, refresh, and per-entry Explorer reveal, inline category refiling,
 * and one-click undo restore actions.
 * @param props Active pet identity, warehouse folder, translator, and optional organizer ledger callbacks.
 * @returns Organizer history ledger panel.
 */
export function PetOrganizerLedgerSection({
  petId,
  fieldId,
  ready,
  warehouseDir,
  t,
  listOrganizedEntries,
  listOrganizeCategories,
  openOrganizedEntry,
  refileOrganizedEntry,
  undoOrganizedEntry,
}: PetOrganizerLedgerSectionProps): React.JSX.Element {
  const [statusFilter, setStatusFilter] = useState<PetOrganizedEntryStatusFilter>('all')
  const [searchQuery, setSearchQuery] = useState('')
  const [entries, setEntries] = useState<readonly PetOrganizedEntry[]>([])
  const [hasLoaded, setHasLoaded] = useState(false)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [categories, setCategories] = useState<readonly string[]>([])
  const [categoriesLoaded, setCategoriesLoaded] = useState(false)
  const [categoriesLoading, setCategoriesLoading] = useState(false)
  const [refilingEntryId, setRefilingEntryId] = useState<string | null>(null)
  const [refileCategory, setRefileCategory] = useState('')
  const [confirmingUndoEntryId, setConfirmingUndoEntryId] = useState<string | null>(null)
  const [busyByEntry, setBusyByEntry] = useState<Readonly<Record<string, EntryBusyKind>>>({})
  const [actionFeedback, setActionFeedback] = useState<LedgerFeedback | null>(null)

  const mountedRef = useRef(true)
  const loadAbortRef = useRef<AbortController | null>(null)
  const categoriesAbortRef = useRef<AbortController | null>(null)
  const actionAbortRefs = useRef<Map<string, AbortController>>(new Map())

  useEffect(() => {
    mountedRef.current = true
    const actionMap = actionAbortRefs.current
    return () => {
      mountedRef.current = false
      loadAbortRef.current?.abort()
      loadAbortRef.current = null
      categoriesAbortRef.current?.abort()
      categoriesAbortRef.current = null
      for (const controller of actionMap.values()) {
        controller.abort()
      }
      actionMap.clear()
    }
  }, [])

  useEffect(() => {
    setRefilingEntryId(null)
    setRefileCategory('')
    setConfirmingUndoEntryId(null)
    setActionFeedback(null)
  }, [petId])

  const loadEntries = useCallback(async (targetStatus: PetOrganizedEntryStatusFilter): Promise<void> => {
    if (listOrganizedEntries === undefined) return
    loadAbortRef.current?.abort()
    const controller = new AbortController()
    loadAbortRef.current = controller
    setLoading(true)
    setLoadError(null)
    setConfirmingUndoEntryId(null)
    try {
      const nextEntries = await listOrganizedEntries(
        { limit: DEFAULT_LEDGER_LIMIT, status: targetStatus },
        controller.signal,
      )
      if (controller.signal.aborted || !mountedRef.current) return
      setEntries(nextEntries)
      setHasLoaded(true)
    } catch (error) {
      if (controller.signal.aborted || !mountedRef.current) return
      setLoadError(extractErrorDetail(error) ?? t('organizerLedgerActionFailed'))
    } finally {
      if (loadAbortRef.current === controller) {
        loadAbortRef.current = null
      }
      if (mountedRef.current) {
        setLoading(false)
      }
    }
  }, [listOrganizedEntries, t])

  const loadCategories = useCallback(async (): Promise<void> => {
    if (listOrganizeCategories === undefined) return
    categoriesAbortRef.current?.abort()
    const controller = new AbortController()
    categoriesAbortRef.current = controller
    setCategoriesLoading(true)
    try {
      const listed = await listOrganizeCategories(controller.signal)
      if (controller.signal.aborted || !mountedRef.current) return
      const unique: string[] = []
      const seen = new Set<string>()
      for (const raw of listed) {
        const trimmed = raw.trim()
        if (trimmed.length === 0 || seen.has(trimmed)) continue
        seen.add(trimmed)
        unique.push(trimmed)
      }
      setCategories(unique)
      setCategoriesLoaded(true)
    } catch {
      if (controller.signal.aborted || !mountedRef.current) return
      setCategoriesLoaded(false)
    } finally {
      if (categoriesAbortRef.current === controller) {
        categoriesAbortRef.current = null
      }
      if (mountedRef.current) {
        setCategoriesLoading(false)
      }
    }
  }, [listOrganizeCategories])

  useEffect(() => {
    if (listOrganizedEntries === undefined) {
      setEntries([])
      setHasLoaded(false)
      setLoading(false)
      setLoadError(null)
      return
    }
    void loadEntries(statusFilter)
  }, [listOrganizedEntries, loadEntries, statusFilter])

  useEffect(() => {
    if (listOrganizeCategories === undefined) {
      setCategories([])
      setCategoriesLoaded(false)
      return
    }
    void loadCategories()
  }, [listOrganizeCategories, loadCategories])

  const beginEntryAction = (entryId: string, kind: EntryBusyKind): AbortController => {
    const previous = actionAbortRefs.current.get(entryId)
    previous?.abort()
    const controller = new AbortController()
    actionAbortRefs.current.set(entryId, controller)
    setBusyByEntry(prev => ({ ...prev, [entryId]: kind }))
    setActionFeedback(null)
    return controller
  }

  const endEntryAction = (entryId: string, controller: AbortController): void => {
    if (actionAbortRefs.current.get(entryId) === controller) {
      actionAbortRefs.current.delete(entryId)
    }
    if (mountedRef.current) {
      setBusyByEntry((prev) => {
        if (!(entryId in prev)) return prev
        const next: Record<string, EntryBusyKind> = {}
        for (const [key, value] of Object.entries(prev)) {
          if (key !== entryId) next[key] = value
        }
        return next
      })
    }
  }

  const reportActionError = (detail: string | undefined): void => {
    setActionFeedback({
      tone: 'error',
      message: detail !== undefined && detail.length > 0
        ? t('organizerLedgerActionFailedDetail', { detail })
        : t('organizerLedgerActionFailed'),
    })
  }

  const handleReveal = async (entry: PetOrganizedEntry): Promise<void> => {
    if (!ready || openOrganizedEntry === undefined) return
    const controller = beginEntryAction(entry.entryId, 'reveal')
    try {
      const outcome = await openOrganizedEntry({ entryId: entry.entryId }, controller.signal)
      if (controller.signal.aborted || !mountedRef.current) return
      if (!outcome.ok) {
        reportActionError(outcome.error?.trim())
        return
      }
      const nextEntry = outcome.entry ?? entry
      setActionFeedback({
        tone: 'status',
        message: t('organizerLedgerRevealSuccess', { fileName: nextEntry.fileName }),
      })
    } catch (error) {
      if (controller.signal.aborted || !mountedRef.current) return
      reportActionError(extractErrorDetail(error))
    } finally {
      endEntryAction(entry.entryId, controller)
    }
  }

  const handleToggleRefile = (entry: PetOrganizedEntry): void => {
    if (refilingEntryId === entry.entryId) {
      setRefilingEntryId(null)
      setRefileCategory('')
      return
    }
    setRefilingEntryId(entry.entryId)
    setRefileCategory(entry.category)
    setConfirmingUndoEntryId(null)
    setActionFeedback(null)
    if (listOrganizeCategories !== undefined && !categoriesLoaded && !categoriesLoading) {
      void loadCategories()
    }
  }

  const handleConfirmRefile = async (entry: PetOrganizedEntry): Promise<void> => {
    const nextCategory = refileCategory.trim()
    if (!ready || refileOrganizedEntry === undefined || nextCategory.length === 0 || nextCategory === entry.category) {
      return
    }
    const controller = beginEntryAction(entry.entryId, 'refile')
    try {
      const trimmedWarehouse = warehouseDir.trim()
      const outcome = await refileOrganizedEntry(
        {
          petId,
          entryId: entry.entryId,
          category: nextCategory,
          ...(trimmedWarehouse.length > 0 ? { warehouseDir: trimmedWarehouse } : {}),
        },
        controller.signal,
      )
      if (controller.signal.aborted || !mountedRef.current) return
      if (!outcome.ok) {
        reportActionError(outcome.error?.trim())
        return
      }
      const updatedEntry: PetOrganizedEntry = outcome.entry ?? {
        ...entry,
        category: nextCategory,
        status: 'refiled',
        updatedAt: Date.now(),
      }
      setEntries(prev => prev.map(item => (item.entryId === entry.entryId ? updatedEntry : item)))
      setRefilingEntryId(null)
      setRefileCategory('')
      setActionFeedback({
        tone: 'status',
        message: t('organizerLedgerRefileSuccess', {
          fileName: updatedEntry.fileName,
          category: updatedEntry.category,
        }),
      })
    } catch (error) {
      if (controller.signal.aborted || !mountedRef.current) return
      reportActionError(extractErrorDetail(error))
    } finally {
      endEntryAction(entry.entryId, controller)
    }
  }

  const handleUndo = async (entry: PetOrganizedEntry): Promise<void> => {
    if (!ready || undoOrganizedEntry === undefined) return
    setConfirmingUndoEntryId(null)
    const controller = beginEntryAction(entry.entryId, 'undo')
    try {
      const outcome = await undoOrganizedEntry({ entryId: entry.entryId }, controller.signal)
      if (controller.signal.aborted || !mountedRef.current) return
      if (!outcome.ok) {
        reportActionError(outcome.error?.trim())
        return
      }
      const updatedEntry: PetOrganizedEntry = outcome.entry ?? {
        ...entry,
        targetPath: entry.sourcePath,
        status: 'undone',
        updatedAt: Date.now(),
      }
      setEntries(prev => prev.map(item => (item.entryId === entry.entryId ? updatedEntry : item)))
      if (refilingEntryId === entry.entryId) {
        setRefilingEntryId(null)
        setRefileCategory('')
      }
      setActionFeedback({
        tone: 'status',
        message: t('organizerLedgerUndoSuccess', { fileName: updatedEntry.fileName }),
      })
    } catch (error) {
      if (controller.signal.aborted || !mountedRef.current) return
      reportActionError(extractErrorDetail(error))
    } finally {
      endEntryAction(entry.entryId, controller)
    }
  }

  const statusScopedEntries = useMemo(
    () => entries.filter(entry => matchesStatusFilter(entry, statusFilter)),
    [entries, statusFilter],
  )

  const trimmedSearch = searchQuery.trim().toLowerCase()
  const visibleEntries = useMemo(() => {
    if (trimmedSearch.length === 0) return statusScopedEntries
    return statusScopedEntries.filter(entry => (
      entry.fileName.toLowerCase().includes(trimmedSearch)
      || entry.category.toLowerCase().includes(trimmedSearch)
      || entry.sourcePath.toLowerCase().includes(trimmedSearch)
      || entry.targetPath.toLowerCase().includes(trimmedSearch)
    ))
  }, [statusScopedEntries, trimmedSearch])

  const emptyMessageKey: PetKey = statusFilter === 'moved'
    ? 'organizerLedgerEmptyMoved'
    : statusFilter === 'undone'
      ? 'organizerLedgerEmptyUndone'
      : 'organizerLedgerEmpty'

  return (
    <div className={css.organizerLedgerPanel} data-pet-organizer-ledger="">
      <div className={css.organizerLedgerHeader}>
        <div className={css.cardTitleGroup}>
          <div className={css.fieldHeaderRow}>
            <span className={css.fieldLabel}>{t('organizerLedgerTitle')}</span>
            {listOrganizedEntries !== undefined && hasLoaded && (
              <span className={css.organizerLedgerCount}>
                {trimmedSearch.length > 0
                  ? t('organizerLedgerCountFiltered', {
                    shown: visibleEntries.length,
                    total: statusScopedEntries.length,
                  })
                  : t('organizerLedgerCount', { count: statusScopedEntries.length })}
              </span>
            )}
          </div>
          <small className={css.hint}>{t('organizerLedgerHint')}</small>
        </div>
        {listOrganizedEntries !== undefined && (
          <Button
            size="sm"
            variant="outline"
            disabled={!ready || loading}
            onClick={() => { void loadEntries(statusFilter) }}
          >
            {t(loading ? 'organizerLedgerRefreshing' : 'organizerLedgerRefresh')}
          </Button>
        )}
      </div>

      {listOrganizedEntries === undefined
        ? <small className={css.hint}>{t('organizerLedgerUnavailable')}</small>
        : (
          <>
            <div className={css.organizerLedgerControls}>
              <fieldset
                className={css.petTabs}
                aria-label={t('organizerLedgerStatusFilterLabel')}
                style={{ margin: 0, padding: 0, border: 0, minInlineSize: 0 }}
              >
                {STATUS_FILTER_ITEMS.map(({ status, labelKey }) => {
                  const active = statusFilter === status
                  return (
                    <button
                      key={status}
                      type="button"
                      className={active ? css.petTabActive : css.petTab}
                      aria-pressed={active}
                      disabled={!ready}
                      onClick={() => {
                        setStatusFilter(status)
                        setRefilingEntryId(null)
                        setRefileCategory('')
                      }}
                    >
                      {t(labelKey)}
                    </button>
                  )
                })}
              </fieldset>
              <div className={css.organizerLedgerSearchWrap}>
                <Input
                  id={`${fieldId}-organizer-ledger-search`}
                  type="search"
                  value={searchQuery}
                  placeholder={t('organizerLedgerSearchPlaceholder')}
                  aria-label={t('organizerLedgerSearchLabel')}
                  disabled={!ready}
                  onChange={(event) => { setSearchQuery(event.target.value) }}
                />
              </div>
            </div>

            {loadError !== null && (
              <p role="alert" className={css.feedback}>{t('organizerLedgerLoadFailed')} {loadError}</p>
            )}

            {actionFeedback !== null && (
              <p
                role={actionFeedback.tone === 'error' ? 'alert' : 'status'}
                className={css.feedback}
              >
                {actionFeedback.message}
              </p>
            )}

            {loading && !hasLoaded && (
              <p role="status" className={css.hint}>{t('organizerLedgerLoading')}</p>
            )}

            {hasLoaded && statusScopedEntries.length === 0 && (
              <div className={css.organizerLedgerEmptyBox}>
                <small className={css.hint}>{t(emptyMessageKey)}</small>
              </div>
            )}

            {hasLoaded && statusScopedEntries.length > 0 && visibleEntries.length === 0 && (
              <div className={css.organizerLedgerEmptyBox}>
                <small className={css.hint}>{t('organizerLedgerNoMatches')}</small>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => { setSearchQuery('') }}
                >
                  {t('organizerLedgerClearSearch')}
                </Button>
              </div>
            )}

            {visibleEntries.length > 0 && (
              <ul className={css.organizerLedgerList} aria-label={t('organizerLedgerListLabel')}>
                {visibleEntries.map((entry) => {
                  const busyKind = busyByEntry[entry.entryId]
                  const isRowBusy = busyKind !== undefined
                  const isActiveMoved = entry.status !== 'undone'
                  const isPickerOpen = refilingEntryId === entry.entryId && isActiveMoved
                  const timestamp = formatLedgerTimestamp(entry.updatedAt || entry.createdAt)
                  const categoryOptions = (
                    categories.includes(entry.category)
                      ? categories
                      : [entry.category, ...categories]
                  ).map(category => ({ value: category, label: category }))

                  return (
                    <li
                      key={entry.entryId}
                      className={css.organizerLedgerItem}
                      data-ledger-entry-id={entry.entryId}
                      data-ledger-status={entry.status}
                    >
                      <div className={css.organizerLedgerItemHead}>
                        <span className={css.organizerLedgerFileName} title={entry.fileName}>
                          {entry.fileName}
                        </span>
                        <span className={css.organizerBadgeCustom}>{entry.category}</span>
                        <span className={statusBadgeClass(entry.status)}>
                          {t(statusBadgeKey(entry.status))}
                        </span>
                        {timestamp !== null && (
                          <time
                            className={css.organizerLedgerTime}
                            dateTime={timestamp.iso}
                            title={timestamp.full}
                          >
                            {timestamp.short}
                          </time>
                        )}
                      </div>

                      <div className={css.organizerLedgerPaths}>
                        <code
                          className={css.organizerLedgerPathChip}
                          title={entry.sourcePath}
                          aria-label={t('organizerLedgerSourcePathAria', { path: entry.sourcePath })}
                        >
                          {formatCompactPath(entry.sourcePath)}
                        </code>
                        <span className={css.organizerLedgerPathArrow} aria-hidden="true">→</span>
                        <code
                          className={css.organizerLedgerPathChip}
                          title={entry.targetPath}
                          aria-label={t('organizerLedgerTargetPathAria', { path: entry.targetPath })}
                        >
                          {formatCompactPath(entry.targetPath)}
                        </code>
                      </div>

                      {isActiveMoved && (
                        <div className={css.organizerLedgerActions}>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={!ready || isRowBusy || openOrganizedEntry === undefined}
                            title={openOrganizedEntry === undefined ? t('disabledHintDesktopOnly') : undefined}
                            onClick={() => { void handleReveal(entry) }}
                          >
                            {t('organizerLedgerActionReveal')}
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={!ready || isRowBusy || refileOrganizedEntry === undefined}
                            title={refileOrganizedEntry === undefined ? t('disabledHintDesktopOnly') : undefined}
                            aria-expanded={isPickerOpen}
                            onClick={() => { handleToggleRefile(entry) }}
                          >
                            {t('organizerLedgerActionRefile')}
                          </Button>
                          {confirmingUndoEntryId === entry.entryId ? (
                            <>
                              <Button
                                size="sm"
                                variant="outline"
                                className={css.dangerButton}
                                data-danger-confirm=""
                                disabled={!ready || isRowBusy || undoOrganizedEntry === undefined}
                                title={undoOrganizedEntry === undefined ? t('disabledHintDesktopOnly') : undefined}
                                onClick={() => { void handleUndo(entry) }}
                              >
                                {t('organizerLedgerActionUndoConfirm')}
                              </Button>
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={isRowBusy}
                                onClick={() => { setConfirmingUndoEntryId(null) }}
                              >
                                {t('cancel')}
                              </Button>
                            </>
                          ) : (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={!ready || isRowBusy || undoOrganizedEntry === undefined}
                              title={undoOrganizedEntry === undefined ? t('disabledHintDesktopOnly') : undefined}
                              onClick={() => {
                                setConfirmingUndoEntryId(entry.entryId)
                                if (refilingEntryId === entry.entryId) {
                                  setRefilingEntryId(null)
                                  setRefileCategory('')
                                }
                              }}
                            >
                              {t('organizerLedgerActionUndo')}
                            </Button>
                          )}
                        </div>
                      )}

                      {isPickerOpen && (
                        <div
                          className={css.organizerLedgerRefileBar}
                          data-ledger-refile-picker={entry.entryId}
                        >
                          {categoryOptions.length === 0
                            ? <small className={css.hint}>{t('organizerLedgerRefileNoCategories')}</small>
                            : (
                              <>
                                <div className={css.organizerLedgerRefileSelect}>
                                  <PetSelectMenu
                                    label={t('organizerLedgerRefileSelectLabel')}
                                    value={refileCategory || entry.category}
                                    options={categoryOptions}
                                    disabled={!ready || isRowBusy || categoriesLoading}
                                    onChange={(nextCategory) => { setRefileCategory(nextCategory) }}
                                  />
                                </div>
                                <div className={css.organizerLedgerRefileBtns}>
                                  <Button
                                    size="sm"
                                    variant="primary"
                                    disabled={
                                      !ready
                                      || isRowBusy
                                      || refileCategory.trim().length === 0
                                      || refileCategory.trim() === entry.category
                                    }
                                    title={
                                      (refileCategory.trim().length === 0 || refileCategory.trim() === entry.category)
                                        ? t('disabledHintSelectDifferentCategory')
                                        : undefined
                                    }
                                    onClick={() => { void handleConfirmRefile(entry) }}
                                  >
                                    {t('organizerLedgerRefileConfirm')}
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    disabled={isRowBusy}
                                    onClick={() => {
                                      setRefilingEntryId(null)
                                      setRefileCategory('')
                                    }}
                                  >
                                    {t('cancel')}
                                  </Button>
                                </div>
                              </>
                            )}
                        </div>
                      )}
                    </li>
                  )
                })}
              </ul>
            )}
          </>
        )}
    </div>
  )
}
