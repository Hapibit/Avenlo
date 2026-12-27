/** Visual desktop file organizer history ledger with status/search filtering and reveal/refile/undo actions. */
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import { useAbortableResource } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { PetOrganizedEntry } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { NS, PetKey } from './locales.ts'
import { PetOrganizerLedgerRow, type LedgerCategoryOption } from './PetOrganizerLedgerRow.tsx'
import type { PetOrganizedEntryStatusFilter, PetPageInjected } from './types.ts'
import css from './PetPage.module.css'

const DEFAULT_LEDGER_LIMIT = 50
const SEARCH_DEBOUNCE_MS = 200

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

const EMPTY_ENTRIES_STATE: { readonly hasLoaded: boolean; readonly items: readonly PetOrganizedEntry[] } = {
  hasLoaded: false,
  items: [],
}
const EMPTY_CATEGORIES_STATE: { readonly loaded: boolean; readonly items: readonly string[] } = {
  loaded: false,
  items: [],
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
 * instant filename/category filtering, refresh, and a per-file menu for Explorer reveal, category changes,
 * and a two-step undo confirmation.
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
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState('')
  const [refilingEntryId, setRefilingEntryId] = useState<string | null>(null)
  const [refileCategory, setRefileCategory] = useState('')
  const refilingEntryIdRef = useRef(refilingEntryId)
  refilingEntryIdRef.current = refilingEntryId
  const refileCategoryRef = useRef(refileCategory)
  refileCategoryRef.current = refileCategory
  const [confirmingUndoEntryId, setConfirmingUndoEntryId] = useState<string | null>(null)
  const [busyByEntry, setBusyByEntry] = useState<Readonly<Record<string, EntryBusyKind>>>({})
  const [actionFeedback, setActionFeedback] = useState<LedgerFeedback | null>(null)

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearchQuery(searchQuery)
    }, SEARCH_DEBOUNCE_MS)
    return () => { window.clearTimeout(timer) }
  }, [searchQuery])

  const mountedRef = useRef(true)
  const actionAbortRefs = useRef<Map<string, AbortController>>(new Map())

  useEffect(() => {
    mountedRef.current = true
    const actionMap = actionAbortRefs.current
    return () => {
      mountedRef.current = false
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

  const {
    data: entriesState,
    loading,
    error: rawLoadError,
    refresh: refreshEntries,
    setData: setEntriesState,
  } = useAbortableResource(
    async (signal) => {
      if (listOrganizedEntries === undefined) return EMPTY_ENTRIES_STATE
      setConfirmingUndoEntryId(null)
      const items = await listOrganizedEntries({ limit: DEFAULT_LEDGER_LIMIT, status: statusFilter }, signal)
      return { hasLoaded: true, items }
    },
    [listOrganizedEntries, statusFilter],
    {
      enabled: listOrganizedEntries !== undefined,
      initialData: EMPTY_ENTRIES_STATE,
      resetOnDisable: true,
    },
  )
  const entries = entriesState.items
  const hasLoaded = entriesState.hasLoaded
  const loadError = rawLoadError === null ? null : (extractErrorDetail(rawLoadError) ?? t('organizerLedgerActionFailed'))
  const setEntries = useCallback((updater: (prev: readonly PetOrganizedEntry[]) => readonly PetOrganizedEntry[]): void => {
    setEntriesState(prev => ({ ...prev, items: updater(prev.items) }))
  }, [setEntriesState])

  const {
    data: categoriesState,
    loading: categoriesLoading,
    refresh: loadCategories,
  } = useAbortableResource(
    async (signal) => {
      if (listOrganizeCategories === undefined) return EMPTY_CATEGORIES_STATE
      const listed = await listOrganizeCategories(signal)
      const unique: string[] = []
      const seen = new Set<string>()
      for (const raw of listed) {
        const trimmed = raw.trim()
        if (trimmed.length === 0 || seen.has(trimmed)) continue
        seen.add(trimmed)
        unique.push(trimmed)
      }
      return { loaded: true, items: unique }
    },
    [listOrganizeCategories],
    {
      enabled: listOrganizeCategories !== undefined,
      initialData: EMPTY_CATEGORIES_STATE,
      resetOnDisable: true,
    },
  )
  const categories = categoriesState.items
  const categoriesLoaded = categoriesState.loaded
  const categoriesMetaRef = useRef({ loaded: categoriesLoaded, loading: categoriesLoading })
  categoriesMetaRef.current = { loaded: categoriesLoaded, loading: categoriesLoading }

  const beginEntryAction = useCallback((entryId: string, kind: EntryBusyKind): AbortController => {
    const previous = actionAbortRefs.current.get(entryId)
    previous?.abort()
    const controller = new AbortController()
    actionAbortRefs.current.set(entryId, controller)
    setBusyByEntry(prev => ({ ...prev, [entryId]: kind }))
    setActionFeedback(null)
    return controller
  }, [])

  const endEntryAction = useCallback((entryId: string, controller: AbortController): void => {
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
  }, [])

  const reportActionError = useCallback((detail: string | undefined): void => {
    setActionFeedback({
      tone: 'error',
      message: detail !== undefined && detail.length > 0
        ? t('organizerLedgerActionFailedDetail', { detail })
        : t('organizerLedgerActionFailed'),
    })
  }, [t])

  const handleReveal = useCallback(async (entry: PetOrganizedEntry): Promise<void> => {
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
  }, [beginEntryAction, endEntryAction, openOrganizedEntry, ready, reportActionError, t])

  const handleToggleRefile = useCallback((entry: PetOrganizedEntry): void => {
    if (refilingEntryIdRef.current === entry.entryId) {
      setRefilingEntryId(null)
      setRefileCategory('')
      return
    }
    setRefilingEntryId(entry.entryId)
    setRefileCategory(entry.category)
    setConfirmingUndoEntryId(null)
    setActionFeedback(null)
    if (listOrganizeCategories !== undefined && !categoriesMetaRef.current.loaded && !categoriesMetaRef.current.loading) {
      loadCategories()
    }
  }, [listOrganizeCategories, loadCategories])

  const handleConfirmRefile = useCallback(async (entry: PetOrganizedEntry): Promise<void> => {
    const nextCategory = refileCategoryRef.current.trim()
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
  }, [beginEntryAction, endEntryAction, petId, ready, refileOrganizedEntry, reportActionError, setEntries, t, warehouseDir])

  const handleUndo = useCallback(async (entry: PetOrganizedEntry): Promise<void> => {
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
      if (refilingEntryIdRef.current === entry.entryId) {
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
  }, [beginEntryAction, endEntryAction, ready, reportActionError, setEntries, t, undoOrganizedEntry])

  const onRowReveal = useCallback((entry: PetOrganizedEntry) => { void handleReveal(entry) }, [handleReveal])
  const onRowConfirmUndo = useCallback((entry: PetOrganizedEntry) => { void handleUndo(entry) }, [handleUndo])
  const onRowConfirmRefile = useCallback((entry: PetOrganizedEntry) => { void handleConfirmRefile(entry) }, [handleConfirmRefile])
  const onRowStartUndoConfirm = useCallback((entryId: string) => {
    setRefilingEntryId(null)
    setRefileCategory('')
    setConfirmingUndoEntryId(entryId)
  }, [])
  const onRowCancelUndo = useCallback(() => { setConfirmingUndoEntryId(null) }, [])
  const onRowCancelRefile = useCallback(() => {
    setRefilingEntryId(null)
    setRefileCategory('')
  }, [])

  const categoryOptionsMap = useMemo(() => {
    const baseOptions: readonly LedgerCategoryOption[] = categories.map(cat => ({ value: cat, label: cat }))
    const byCategory = new Map<string, readonly LedgerCategoryOption[]>()
    for (const entry of entries) {
      if (byCategory.has(entry.category)) continue
      byCategory.set(
        entry.category,
        categories.includes(entry.category)
          ? baseOptions
          : [{ value: entry.category, label: entry.category }, ...baseOptions],
      )
    }
    return { baseOptions, byCategory }
  }, [categories, entries])

  const statusScopedEntries = useMemo(
    () => entries.filter(entry => matchesStatusFilter(entry, statusFilter)),
    [entries, statusFilter],
  )

  const trimmedSearch = debouncedSearchQuery.trim().toLowerCase()
  const visibleEntries = useMemo(() => {
    if (trimmedSearch.length === 0) return statusScopedEntries
    return statusScopedEntries.filter(entry => (
      entry.fileName.toLowerCase().includes(trimmedSearch)
      || entry.category.toLowerCase().includes(trimmedSearch)
      || entry.sourcePath.toLowerCase().includes(trimmedSearch)
      || entry.targetPath.toLowerCase().includes(trimmedSearch)
    ))
  }, [statusScopedEntries, trimmedSearch])

  const handleSearchChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setSearchQuery(event.target.value)
  }, [])
  const handleClearSearch = useCallback(() => {
    setSearchQuery('')
    setDebouncedSearchQuery('')
  }, [])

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
            onClick={refreshEntries}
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
                  onChange={handleSearchChange}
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
                  onClick={handleClearSearch}
                >
                  {t('organizerLedgerClearSearch')}
                </Button>
              </div>
            )}

            {visibleEntries.length > 0 && (
              <ul className={css.organizerLedgerList} aria-label={t('organizerLedgerListLabel')}>
                {visibleEntries.map((entry) => {
                  const isActiveMoved = entry.status !== 'undone'
                  const isPickerOpen = refilingEntryId === entry.entryId && isActiveMoved
                  const isConfirmingUndo = confirmingUndoEntryId === entry.entryId && isActiveMoved
                  return (
                    <PetOrganizerLedgerRow
                      key={entry.entryId}
                      entry={entry}
                      ready={ready}
                      isRowBusy={busyByEntry[entry.entryId] !== undefined}
                      isConfirmingUndo={isConfirmingUndo}
                      isPickerOpen={isPickerOpen}
                      refileCategory={isPickerOpen ? refileCategory : ''}
                      categoriesLoading={categoriesLoading}
                      categoryOptions={categoryOptionsMap.byCategory.get(entry.category) ?? categoryOptionsMap.baseOptions}
                      canReveal={openOrganizedEntry !== undefined}
                      canRefile={refileOrganizedEntry !== undefined}
                      canUndo={undoOrganizedEntry !== undefined}
                      t={t}
                      onReveal={onRowReveal}
                      onToggleRefile={handleToggleRefile}
                      onStartUndoConfirm={onRowStartUndoConfirm}
                      onConfirmUndo={onRowConfirmUndo}
                      onCancelUndo={onRowCancelUndo}
                      onRefileCategoryChange={setRefileCategory}
                      onConfirmRefile={onRowConfirmRefile}
                      onCancelRefile={onRowCancelRefile}
                    />
                  )
                })}
              </ul>
            )}
          </>
        )}
    </div>
  )
}
