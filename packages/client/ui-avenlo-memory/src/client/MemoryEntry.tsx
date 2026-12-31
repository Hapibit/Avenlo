/** The Session-header human entry; resource and review actions are supplied by the framework. */
import type { LocaleSnapshot } from '@deepseek-ai/dsh-client-locale/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-resources/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type React from 'react'
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { IconRightUpOutlineRegular, useDismissOnOutsidePointer } from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  AVENLO_OPEN_MEMORY_EVENT,
  isImeComposing,
  useAbortableResource,
  useAnchoredPosition,
  type StudyOpenMemoryDetail,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type {
  MemoryCategory,
  MemoryId,
  MemoryLedgerReport,
  MemoryOwnerFilter,
  MemoryOwnerQuery,
  MemoryScope,
} from '@deepseek-ai/dsh-avenlo-memory/types'
import { defaultScopeKind, needsSensitiveConfirmation } from '@deepseek-ai/dsh-avenlo-memory/confirmation-policy'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  CompanionEditDrafts,
  CompanionHumanActions,
  CompanionLifestyleTab,
  CompanionLifestyleTabRequest,
  CompanionRelationshipMilestone,
  CompanionRootSessionOption,
  EntryActionResult,
  MemoryEntryInjected,
  MemoryLocaleHookFace,
  MemoryPageView,
  PendingMemoryFilterRequest,
} from './types.ts'
import { memoryAddress, ownerMemoryAddress } from './resource.ts'
import { normalizeMemoryExpiryInput } from './memory-export.ts'
import { NS } from './locales.ts'
import { buildEvolutionRecordLookup } from './MemoryEvolutionCard.tsx'
import { pendingDraftReasonKey } from './ui-helpers.ts'
import { DOMAIN_FILTER_LABELS, SCOPE_FILTER_LABELS } from './memory-entry-parts.tsx'
import { visibleBookTabs, type BookTab } from './CompanionNavigation.tsx'
import { personaBaseOf, readCompanionDrafts, restoreCompanionDrafts, writeCompanionDrafts } from './companion-draft-storage.ts'
import {
  CompanionCapsuleTrigger,
  type CompanionCapsuleRuntime,
  type CompanionPendingCounts,
} from './CompanionCapsule.tsx'
import { useMemoryEntryActions } from './useMemoryEntryActions.ts'
import { useMemoryBackupActions } from './useMemoryBackupActions.ts'
import { MemoryEntryPanelBody, MemoryEscalationStrip } from './MemoryEntryPanelBody.tsx'
import css from './MemoryEntry.module.css'

export { pendingDraftReasonKey }

/** Derived resource, locale and action shares used by this entry. */
export type MemoryEntryProps = Pick<PropsRuntime<'conversation.session.header.utilities'>, 'useResource'>
  & PropsLocale<typeof NS> & {
    presentation?: 'popover' | 'page'
    actionSessionId?: SessionId
    actionWorkspaceId?: Extract<MemoryScope, { kind: 'workspace' }>['workspaceId']
    sessionOptions?: readonly CompanionRootSessionOption[]
    heroActions?: Partial<CompanionHumanActions> | undefined
    requestReview?: (sessionId: SessionId, signal: AbortSignal) => Promise<{ text: string }>
    verifyLedger?: (signal: AbortSignal) => Promise<MemoryLedgerReport>
    capsuleRuntime?: CompanionCapsuleRuntime | undefined
    getPendingMemoryFilter?: (() => PendingMemoryFilterRequest | null) | undefined
    clearPendingMemoryFilter?: ((seq: number) => void) | undefined
  }
  & Partial<InjectFace<MemoryLocaleHookFace>>
  & (
    | (InjectFace<MemoryEntryInjected> & { view?: 'session' })
    | (InjectFace<Omit<MemoryEntryInjected, 'sessionId'>> & {
      view: 'owner'
      reject?: (ids: MemoryId[], signal: AbortSignal) => Promise<EntryActionResult>
    })
  )

const HIDDEN_POPOVER_STYLE: CSSProperties = { visibility: 'hidden', left: 0, top: 0 }
const POPOVER_REOPEN_GUARD_MS = 180
const FALLBACK_LOCALE_SNAPSHOT: LocaleSnapshot = { active: 'zh', locales: [], revision: 0 }
const NOOP_LOCALE_SUBSCRIBE = (): (() => void) => () => {}

const useFallbackLocale: NonNullable<MemoryEntryProps['useLocale']> = selector =>
  useSyncExternalStore(
    NOOP_LOCALE_SUBSCRIBE,
    () => selector(FALLBACK_LOCALE_SNAPSHOT),
    () => selector(FALLBACK_LOCALE_SNAPSHOT),
  )

interface OpenMemoryEntryEventDetail extends StudyOpenMemoryDetail {
  readonly mode?: unknown
  readonly anchorRect?: { readonly top?: number; readonly left?: number }
}

declare global {
  interface WindowEventMap {
    'avenlo:open-memory-entry': CustomEvent<OpenMemoryEntryEventDetail | undefined>
  }
}

export function MemoryEntry(props: MemoryEntryProps): React.JSX.Element | null {
  const {
    t, useResource, useLocale, review, remember, importBackupItem, correct, correctWithIntent, unmuteForSession,
    forget, changeScope, undo, promoteToGlobal, reverifyRecord,
    listDueStudyReviews, recordStudyReview, listPendingSuggestions, settlePendingSuggestions, dismissPendingSuggestions,
    rollbackCausalClosure, inspectHealth, runDreamHygiene, setGrowthEnabled,
    removeRecent, unshareRecent, companionActions, requestReview, verifyLedger, capsuleRuntime, listEscalations,
    acknowledgeEscalation, listProspectiveTriggers, addProspectiveTrigger, resolveProspectiveTrigger,
    snoozeProspectiveTrigger, removeProspectiveTrigger, resolveConflictPair, loadGraphRecords,
    openStudyWorkbench, getPendingMemoryFilter, clearPendingMemoryFilter,
    presentation = 'popover',
  } = props

  const readLocale = useLocale ?? useFallbackLocale
  const activeLocale = readLocale(snapshot => snapshot.active)
  const mergedHeroActions = useMemo(
    () => ({ ...companionActions, ...props.heroActions }),
    [companionActions, props.heroActions],
  )
  const owner = props.view === 'owner'
  const reviewSessionId = owner ? props.actionSessionId : props.sessionId
  const [requestedOpen, setRequestedOpen] = useState(false)
  const [questionHidden, setQuestionHidden] = useState(false)
  const page = presentation === 'page'
  const open = (page || requestedOpen) && !questionHidden

  const [pendingPage, setPendingPage] = useState(0)
  const [pendingUpdatesExpanded, setPendingUpdatesExpanded] = useState<boolean>()
  const [approvedPage, setApprovedPage] = useState(0)
  const [recentPage, setRecentPage] = useState(0)
  const [historyPage, setHistoryPage] = useState(0)
  const [evolutionPage, setEvolutionPage] = useState(0)
  const [revision, setRevision] = useState(0)
  const [capsuleStatusRevision, setCapsuleStatusRevision] = useState(0)
  const [manualOpen, setManualOpen] = useState(false)
  const manualTextRef = useRef<HTMLTextAreaElement>(null)
  const focusManual = useRef(false)
  const tRef = useRef(t)
  tRef.current = t
  const mountedRef = useRef(true)

  const [requestedTab, setTab] = useState<BookTab>(page ? 'companion' : 'current')
  const [tabNavDir, setTabNavDir] = useState<'none' | 'forward' | 'backward'>('none')
  const prevTabIndexRef = useRef<number | null>(null)

  const [lifestyleRequest, setLifestyleRequest] = useState<CompanionLifestyleTabRequest | undefined>(undefined)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const tabId = useId()
  const [newText, setNewText] = useState('')
  const [newExpiry, setNewExpiry] = useState('')
  const [newCategory, setNewCategory] = useState<MemoryCategory>('user_fact')
  const [searchText, setSearchText] = useState('')
  const [debouncedSearchText, setDebouncedSearchText] = useState('')
  const [sourceFilter, setSourceFilter] = useState<MemoryOwnerQuery['source']>('all')
  const [categoryFilter, setCategoryFilter] = useState<NonNullable<MemoryOwnerQuery['category']>>('all')
  const [domainFilter, setDomainFilter] = useState<NonNullable<MemoryOwnerQuery['domain']>>('all')
  const [scopeFilter, setScopeFilter] = useState<MemoryOwnerFilter>('all')
  const [historyStatusFilter, setHistoryStatusFilter] = useState<NonNullable<MemoryOwnerQuery['historyStatus']>>('all')
  const [historySection, setHistorySection] = useState<'changes' | 'evolutions'>('evolutions')
  const [filtersOpen, setFiltersOpen] = useState(false)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const focusSearchRef = useRef(false)
  const [newScope, setNewScope] = useState<MemoryScope['kind'] | 'auto'>(owner ? 'global' : 'auto')
  const [companionDrafts, setCompanionDrafts] = useState<CompanionEditDrafts>({ identity: null, style: null, trait: '', traitEdit: null })
  const companionDraftStorageLoaded = useRef(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const [externalPosition, setExternalPosition] = useState<CSSProperties | null>(null)
  const [memoryOnlyPopover, setMemoryOnlyPopover] = useState(false)
  const lastDismissedAt = useRef(0)
  const clearImportReceiptRef = useRef<() => void>(() => {})

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (searchText === '') { setDebouncedSearchText(''); return }
    const timer = window.setTimeout(() => { setDebouncedSearchText(searchText) }, 200)
    return () => { window.clearTimeout(timer) }
  }, [searchText])

  const queryState: MemoryOwnerQuery = {
    text: debouncedSearchText, source: sourceFilter, category: categoryFilter,
    ...(domainFilter === 'all' ? {} : { domain: domainFilter }),
    historyStatus: requestedTab === 'history' ? historyStatusFilter : 'all',
  }
  const address = !open ? '' : props.view === 'owner'
    ? ownerMemoryAddress(scopeFilter, pendingPage, approvedPage, historyPage, evolutionPage, revision, queryState)
    : memoryAddress(props.sessionId, pendingPage, approvedPage, historyPage, evolutionPage, revision, scopeFilter, queryState)
  const resource = useResource<'avenlomemory'>(address)
  const resourceScopeKey = props.view === 'owner' ? 'owner' : `session:${props.sessionId}`
  const lastLiveResourceRef = useRef<{
    readonly scopeKey: string
    readonly address: string
    readonly value: MemoryPageView
  } | null>(null)
  if (!open || (lastLiveResourceRef.current !== null && lastLiveResourceRef.current.scopeKey !== resourceScopeKey)) {
    lastLiveResourceRef.current = null
  }
  if (resource.value !== undefined) {
    lastLiveResourceRef.current = { scopeKey: resourceScopeKey, address, value: resource.value }
  } else if (
    resource.status === 'failed'
    || (lastLiveResourceRef.current !== null && lastLiveResourceRef.current.address === address)
  ) {
    lastLiveResourceRef.current = null
  }
  const data = resource.value ?? (resource.status === 'loading' ? lastLiveResourceRef.current?.value : undefined)
  const hasCompanion = data?.persona !== undefined && data.current !== undefined
  const hasCompanionService = companionActions !== undefined || hasCompanion
  const hasQq = page && owner && hasCompanionService && companionActions?.qqPane !== undefined
  const tab = (!hasCompanion && requestedTab === 'companion')
    || (!hasCompanionService && (requestedTab === 'lifestyle' || requestedTab === 'todo'))
    || (!owner && !hasCompanion && requestedTab === 'lifestyle')
    || (!hasQq && requestedTab === 'qq')
    ? 'current'
    : requestedTab
  const tabOrder = useMemo(
    () => visibleBookTabs(page && owner, hasCompanion, hasQq, hasCompanionService),
    [hasCompanion, hasCompanionService, hasQq, owner, page],
  )
  const selectTab = useCallback((next: BookTab): void => {
    const nextIdx = tabOrder.indexOf(next)
    const prevIdx = prevTabIndexRef.current ?? tabOrder.indexOf(tab)
    if (nextIdx >= 0 && prevIdx >= 0 && nextIdx !== prevIdx) {
      setTabNavDir(nextIdx > prevIdx ? 'forward' : 'backward')
      prevTabIndexRef.current = nextIdx
    } else {
      setTabNavDir('none')
    }
    setTab(next)
  }, [tab, tabOrder])
  const [visitedTabs, setVisitedTabs] = useState<ReadonlySet<BookTab>>(() => new Set())
  useEffect(() => {
    if (tab === 'lifestyle' || tab === 'todo' || tab === 'qq') setVisitedTabs(prev => (prev.has(tab) ? prev : new Set(prev).add(tab)))
  }, [tab])

  useEffect(() => {
    if (!page || tab !== 'current') return
    const isEditableElement = (el: EventTarget | null): boolean => {
      if (!(el instanceof Element)) return false
      if (el.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])') !== null) {
        return true
      }
      return el instanceof HTMLElement && el.isContentEditable
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || event.key === 'Process' || event.repeat || !searchInputRef.current) return
      if (event.metaKey || event.ctrlKey || event.altKey || event.key !== '/') return
      const active = typeof document !== 'undefined' ? document.activeElement : null
      if (isEditableElement(event.target) || isEditableElement(active)) return
      event.preventDefault()
      searchInputRef.current.focus()
      searchInputRef.current.select()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown) }
  }, [page, tab])

  const exportableRecords = useMemo(
    () => (data === undefined ? [] : data.approved.filter(record => record.status === 'active')),
    [data],
  )
  const confirmContextKey = `${open ? '1' : '0'}|${tab}|${historySection}|${address}`
  const propsReject = props.view === 'owner' ? props.reject : undefined

  const actions = useMemoryEntryActions({
    t, tRef, owner, open, tab, reviewSessionId, revision, setRevision, data, exportableRecords,
    confirmContextKey, mountedRef,
    onStartAction: () => { clearImportReceiptRef.current() },
    setQuestionHidden, setPendingUpdatesExpanded,
    review, forget, undo, reverifyRecord, listDueStudyReviews, recordStudyReview,
    listPendingSuggestions, settlePendingSuggestions, dismissPendingSuggestions,
    rollbackCausalClosure, inspectHealth, runDreamHygiene, setGrowthEnabled,
    removeRecent, unshareRecent, requestReview, verifyLedger, capsuleRuntime,
    listEscalations, acknowledgeEscalation, resolveConflictPair,
    loadGraphRecords, propsReject,
  })

  const ready = resource.status === 'live' && data !== undefined && !actions.busy
  const memoryFiltered = searchText.trim() !== '' || sourceFilter !== 'all'
    || categoryFilter !== 'all' || domainFilter !== 'all' || scopeFilter !== 'all'
  const historyFiltered = memoryFiltered || historyStatusFilter !== 'all'

  const backup = useMemoryBackupActions({
    data, exportableRecords, t, tRef, owner, ready, busy: actions.busy, memoryFiltered, mountedRef,
    actionWorkspaceId: props.actionWorkspaceId,
    actionSessionId: reviewSessionId,
    loadGraphRecords, remember, importBackupItem, performStable: actions.performStable,
    setActionFailed: actions.setActionFailed, setFeedback: actions.setFeedback,
  })
  clearImportReceiptRef.current = backup.clearImportReceipt

  const emptyLibrary = page && data !== undefined && data.memoryError === undefined && !historyFiltered
    && data.approvedTotal === 0 && data.pendingTotal === 0 && data.recent.length === 0
    && (actions.healthReport?.summary.activeCount ?? 0) === 0
  const inheritedFilters = tab === 'history' && historyFiltered ? [
    sourceFilter === 'manual' ? t('sourceManual') : sourceFilter === 'conversation' ? t('sourceConversation') : null,
    categoryFilter !== 'all' ? t(categoryFilter) : null,
    domainFilter !== 'all' ? t(DOMAIN_FILTER_LABELS[domainFilter]) : null,
    scopeFilter !== 'all' ? t(SCOPE_FILTER_LABELS[scopeFilter]) : null,
  ].filter((value): value is string => value !== null) : []
  const evolutionRecordById = useMemo(() => buildEvolutionRecordLookup(data?.approved, data?.history), [data?.approved, data?.history])
  const preferenceByFactId = useMemo(
    () => new Map((data?.preferences ?? []).map(item => [item.factId, item])),
    [data?.preferences],
  )

  const resetListPages = useCallback(() => {
    setPendingPage(0); setApprovedPage(0); setRecentPage(0); setHistoryPage(0); setEvolutionPage(0)
  }, [])
  const handleSelectHistoryStatus = useCallback((status: NonNullable<MemoryOwnerQuery['historyStatus']>) => {
    setHistoryStatusFilter(status); resetListPages()
  }, [resetListPages])
  const clearFilters = useCallback(() => {
    setSearchText(''); setDebouncedSearchText(''); setSourceFilter('all'); setCategoryFilter('all'); setDomainFilter('all')
    setScopeFilter('all'); setHistoryStatusFilter('all'); resetListPages()
  }, [resetListPages])
  const jumpToSearch = useCallback((queryText: string) => {
    setSourceFilter('all'); setCategoryFilter('all'); setDomainFilter('all')
    setScopeFilter('all'); setHistoryStatusFilter('all')
    setSearchText(queryText); setDebouncedSearchText(queryText); resetListPages()
  }, [resetListPages])

  const position = useAnchoredPosition({ open: open && !page, anchorRef: triggerRef, panelRef, side: 'bottom', gap: 8, margin: 16 })
  useDismissOnOutsidePointer(rootRef, open && !page && backup.importPreview === null && !actions.studyReviewOpen, (next) => {
    if (!next) {
      lastDismissedAt.current = Date.now()
      setExternalPosition(null)
      setMemoryOnlyPopover(false)
    }
    setRequestedOpen(next)
  }, panelRef)

  const applyMemoryNavigationFilter = useCallback((detail: StudyOpenMemoryDetail): boolean => {
    const hasDomain = detail.domain === 'study'
    const nextQuery = typeof detail.query === 'string' ? detail.query.trim() : ''
    const hasQuery = nextQuery.length > 0
    const hasRecordId = typeof detail.recordId === 'string' && detail.recordId.trim().length > 0
    if (!hasDomain && !hasQuery && !hasRecordId) return false
    setTab('current')
    if (hasDomain) setDomainFilter('study')
    if (hasQuery) {
      setSearchText(nextQuery)
      setDebouncedSearchText(nextQuery)
    } else if (hasDomain) {
      setSearchText('')
      setDebouncedSearchText('')
    }
    resetListPages()
    focusSearchRef.current = true
    return true
  }, [resetListPages])

  useEffect(() => {
    if (!page || !owner) return
    const pending = getPendingMemoryFilter?.()
    if (pending === null || pending === undefined) return
    applyMemoryNavigationFilter(pending.detail)
    clearPendingMemoryFilter?.(pending.seq)
  }, [applyMemoryNavigationFilter, clearPendingMemoryFilter, getPendingMemoryFilter, owner, page])

  useEffect(() => {
    if (typeof window === 'undefined') return
    if (page && owner) {
      const onOpenMemoryPage = (event: WindowEventMap['avenlo:open-memory-entry']): void => {
        const detail = event.detail
        if (detail === undefined) return
        if (applyMemoryNavigationFilter(detail)) {
          const pending = getPendingMemoryFilter?.()
          if (pending !== null && pending !== undefined) {
            clearPendingMemoryFilter?.(pending.seq)
          }
        }
      }
      window.addEventListener(AVENLO_OPEN_MEMORY_EVENT, onOpenMemoryPage)
      return () => { window.removeEventListener(AVENLO_OPEN_MEMORY_EVENT, onOpenMemoryPage) }
    }
    if (page || owner) return
    const onOpenMemory = (event: WindowEventMap['avenlo:open-memory-entry']): void => {
      const detail = event.detail
      if (typeof detail?.sessionId === 'string' && detail.sessionId !== reviewSessionId) return
      if (detail?.open === false) {
        setRequestedOpen(false); setExternalPosition(null); setMemoryOnlyPopover(false); return
      }
      if (detail?.open === undefined && Date.now() - lastDismissedAt.current < POPOVER_REOPEN_GUARD_MS) return
      const anchor = detail?.anchorRect
      const left = anchor?.left
      const top = anchor?.top
      // CSS clamps the position again whenever the viewport changes.
      setExternalPosition({
        left: typeof left === 'number' && Number.isFinite(left)
          ? `clamp(16px, calc(${left}px - var(--book-width) - 12px), calc(100vw - var(--book-width) - 16px))`
          : 'max(16px, calc(100vw - var(--book-width) - 312px))',
        top: typeof top === 'number' && Number.isFinite(top)
          ? `clamp(var(--book-top), ${top - 104}px, calc(100dvh - var(--book-bottom) - var(--book-height)))`
          : 'var(--book-top)',
        maxHeight: 'var(--book-height)',
      })
      const wantAdd = detail?.mode === 'add'
      setMemoryOnlyPopover(true); setPendingUpdatesExpanded(false); setFiltersOpen(false); setTab('current')
      if (detail !== undefined) applyMemoryNavigationFilter(detail)
      focusManual.current = wantAdd
      if (wantAdd) { setManualOpen(true); setRequestedOpen(true); return }
      setManualOpen(false)
      setRequestedOpen(previous => (typeof detail?.open === 'boolean' ? detail.open : !previous))
    }
    window.addEventListener(AVENLO_OPEN_MEMORY_EVENT, onOpenMemory)
    return () => { window.removeEventListener(AVENLO_OPEN_MEMORY_EVENT, onOpenMemory) }
  }, [applyMemoryNavigationFilter, clearPendingMemoryFilter, getPendingMemoryFilter, owner, page, reviewSessionId])

  useEffect(() => {
    if (!focusSearchRef.current || tab !== 'current' || !open) return
    if (searchInputRef.current === null) return
    focusSearchRef.current = false
    searchInputRef.current.focus()
  }, [open, tab, data])

  useEffect(() => {
    if (page) return
    setRequestedOpen(false); setExternalPosition(null); setMemoryOnlyPopover(false)
  }, [page, reviewSessionId])
  useEffect(() => {
    if (open && !page) panelRef.current?.focus()
  }, [open, page])
  useEffect(() => {
    if (!open || !manualOpen) focusManual.current = false
    if (!ready || !focusManual.current || !manualTextRef.current) return
    focusManual.current = false
    manualTextRef.current.focus()
  }, [open, manualOpen, ready, tab])

  const subscribeChanges = props.subscribeChanges
  const hasCapsuleStatusReader = !page && !owner && capsuleRuntime?.readCapsuleStatus !== undefined
  const setEscalationRevision = actions.setEscalationRevision
  useEffect(() => {
    if ((!open && listEscalations === undefined && !hasCapsuleStatusReader) || subscribeChanges === undefined) return
    const controller = new AbortController()
    let queued = false
    subscribeChanges(() => {
      if (controller.signal.aborted || queued) return
      queued = true
      queueMicrotask(() => {
        queued = false
        if (controller.signal.aborted) return
        if (open) setRevision(value => value + 1)
        if (listEscalations !== undefined) setEscalationRevision(value => value + 1)
        if (hasCapsuleStatusReader) setCapsuleStatusRevision(value => value + 1)
      })
    }, controller.signal)
    return () => { controller.abort() }
  }, [open, subscribeChanges, listEscalations, hasCapsuleStatusReader, setEscalationRevision])

  const { data: liveCapsulePending } = useAbortableResource<CompanionPendingCounts>(
    async (signal) => {
      const readStatus = capsuleRuntime?.readCapsuleStatus
      if (readStatus === undefined) return { cues: 0, drafts: 0 }
      const snapshot = await readStatus(reviewSessionId, signal)
      return {
        cues: Math.max(0, Math.floor(snapshot.cueStatus?.count ?? 0)),
        drafts: Math.max(0, Math.floor(snapshot.pendingDraftsCount ?? 0)),
      }
    },
    [capsuleRuntime, reviewSessionId, capsuleStatusRevision, revision],
    { enabled: hasCapsuleStatusReader, resetOnDisable: true },
  )
  const loadHeroMilestones = mergedHeroActions.getLifeHeroSnapshot
  const { data: heroMilestones } = useAbortableResource<readonly CompanionRelationshipMilestone[] | undefined>(
    async signal => (loadHeroMilestones ? (await loadHeroMilestones(signal, reviewSessionId)).relationship.milestones : undefined),
    [loadHeroMilestones, reviewSessionId, revision],
    { enabled: open && page && owner && tab === 'lifestyle' && loadHeroMilestones !== undefined, initialData: undefined },
  )

  const setFeedback = actions.setFeedback
  useEffect(() => {
    if (data?.persona === undefined) return
    const committed = personaBaseOf(data.persona)
    if (!companionDraftStorageLoaded.current) {
      companionDraftStorageLoaded.current = true
      const stored = readCompanionDrafts()
      if (stored !== null) {
        const restored = restoreCompanionDrafts(stored, committed)
        const discarded = (stored.identity !== null && restored.identity === null) || (stored.style !== null && restored.style === null)
        if (restored.identity !== null || restored.style !== null || restored.trait !== '' || restored.traitEdit !== null) {
          setCompanionDrafts(restored)
          if (discarded) setFeedback('personaDraftDiscarded')
          return
        }
        if (discarded) setFeedback('personaDraftDiscarded')
      }
    }
    writeCompanionDrafts(companionDrafts)
  }, [data, companionDrafts, setFeedback])

  useEffect(() => {
    if (page || !open || backup.importPreview !== null) return
    const node = panelRef.current
    if (node === null) return
    const onEscape = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== 'Escape' || isImeComposing(event)) return
      event.preventDefault(); event.stopPropagation(); setRequestedOpen(false); triggerRef.current?.focus()
    }
    node.addEventListener('keydown', onEscape)
    return () => { node.removeEventListener('keydown', onEscape) }
  }, [open, page, backup.importPreview])

  const scrollToTop = useCallback((): void => {
    const host = panelRef.current?.closest<HTMLElement>(`.${css.pageHost}`)
    if (host) host.scrollTop = 0
  }, [])
  const setActionFailed = actions.setActionFailed
  const clearImportReceipt = backup.clearImportReceipt
  const navigateWithScrollTop = useCallback((nextTab: BookTab): void => {
    setSettingsOpen(false)
    selectTab(nextTab); setActionFailed(null); setFeedback(null); clearImportReceipt(); scrollToTop()
  }, [clearImportReceipt, scrollToTop, selectTab, setActionFailed, setFeedback])
  const openLifestyleTab = useCallback((targetTab: CompanionLifestyleTab): void => {
    if (targetTab === 'qq' && hasQq) {
      navigateWithScrollTop('qq')
      return
    }
    navigateWithScrollTop('lifestyle')
    setLifestyleRequest(previous => ({ tab: targetTab, token: (previous?.token ?? 0) + 1 }))
  }, [hasQq, navigateWithScrollTop])
  const handleOpenQqTab = useCallback((): void => {
    if (hasQq) navigateWithScrollTop('qq')
  }, [hasQq, navigateWithScrollTop])
  const openDiary = useCallback((): void => { openLifestyleTab('life') }, [openLifestyleTab])
  const bumpRevision = useCallback(() => { setRevision(value => value + 1) }, [])
  const handleToggleSettings = useCallback(() => {
    if (settingsOpen) {
      setSettingsOpen(false)
    } else {
      if (tab !== 'companion') {
        selectTab('companion')
        setActionFailed(null)
        setFeedback(null)
        clearImportReceipt()
      }
      setSettingsOpen(true)
    }
    scrollToTop()
  }, [clearImportReceipt, scrollToTop, selectTab, setActionFailed, setFeedback, settingsOpen, tab])
  const handleClosePopover = useCallback(() => {
    setRequestedOpen(false); setMemoryOnlyPopover(false); triggerRef.current?.focus()
  }, [])
  const handleCompactTabChange = useCallback((value: BookTab) => {
    selectTab(value); setFeedback(null); clearImportReceipt(); setActionFailed(null)
  }, [clearImportReceipt, selectTab, setActionFailed, setFeedback])
  const handleSearchInputChange = useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    setSearchText(event.currentTarget.value); resetListPages()
  }, [resetListPages])
  const handleSourceFilterChange = useCallback((id: NonNullable<MemoryOwnerQuery['source']>) => {
    setSourceFilter(id); resetListPages()
  }, [resetListPages])
  const handleDomainFilterSelect = useCallback((domain: NonNullable<MemoryOwnerQuery['domain']>) => {
    setDomainFilter(domain); resetListPages()
  }, [resetListPages])
  const handleCategoryFilterSelect = useCallback((category: NonNullable<MemoryOwnerQuery['category']>) => {
    setCategoryFilter(category); resetListPages()
  }, [resetListPages])
  const handleScopeFilterSelect = useCallback((scope: MemoryOwnerFilter) => {
    setScopeFilter(scope); resetListPages()
  }, [resetListPages])
  const handleTogglePendingUpdates = useCallback(() => {
    setPendingUpdatesExpanded(prev => !(prev ?? (page && data?.pendingTotal === 1)))
  }, [data?.pendingTotal, page])
  const handleToggleManualOpen = useCallback(() => {
    setManualOpen((value) => { focusManual.current = !value; return !value })
  }, [])
  const handleSubmitManualForm = useCallback((event: React.SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!ready || newText.trim() === '') return
    const normalizedExpiry = normalizeMemoryExpiryInput(newExpiry)
    const confirms = !owner && (needsSensitiveConfirmation(newText) || (newScope === 'global' && defaultScopeKind(newText, normalizedExpiry) !== 'global'))
    void actions.performStable(
      signal => remember(newText, newCategory, newScope === 'auto' ? undefined : newScope, normalizedExpiry, signal),
      'remembered',
      confirms,
    ).then((result) => {
      if (result !== undefined && !result.cancelled) { setNewText(''); setNewExpiry(''); setManualOpen(false) }
    })
  }, [actions, newCategory, newExpiry, newScope, newText, owner, ready, remember])
  const handleHistorySectionChange = useCallback((value: 'changes' | 'evolutions') => {
    setHistorySection(value)
    if (value === 'evolutions' && historyStatusFilter !== 'all') {
      setHistoryStatusFilter('all'); resetListPages()
    }
  }, [historyStatusFilter, resetListPages])
  const handleOpenMemoryTab = useCallback(() => { navigateWithScrollTop('current') }, [navigateWithScrollTop])
  const handleOpenTodosTab = useCallback(() => { navigateWithScrollTop('todo') }, [navigateWithScrollTop])
  const handleClearActionFailed = useCallback(() => { setActionFailed(null) }, [setActionFailed])
  const handleToggleCapsulePopover = useCallback(() => {
    setExternalPosition(null); setMemoryOnlyPopover(false); setPendingUpdatesExpanded(true)
    setRequestedOpen(value => !value)
  }, [])

  const heading = page && hasCompanionService
    ? t('companionNavigation')
    : (page && owner ? t('memoryNavigation') : t('title'))
  const hasStudyItems = data !== undefined && (
    data.approved.some(record => record.domain === 'study')
    || actions.dueStudyReviews.length > 0
  )
  const showPending = pendingUpdatesExpanded ?? (page && data?.pendingTotal === 1)
  const canRejectDraft = (props.view === 'owner' && props.reject !== undefined) || capsuleRuntime?.rejectDraft !== undefined

  const panelBody = open ? (
    <MemoryEntryPanelBody
      t={t} activeLocale={activeLocale} useResource={useResource} page={page} owner={owner} ready={ready}
      tab={tab} tabId={tabId} tabNavDir={tabNavDir} visitedTabs={visitedTabs}
      hasCompanion={hasCompanion} hasCompanionService={hasCompanionService} hasQq={hasQq}
      settingsOpen={settingsOpen} memoryOnlyPopover={memoryOnlyPopover}
      heading={heading} revision={revision} resourceStatus={resource.status}
      data={data} emptyLibrary={emptyLibrary} reviewSessionId={reviewSessionId}
      currentSessionId={props.view === 'owner' ? undefined : props.sessionId}
      actionSessionId={props.actionSessionId} actionWorkspaceId={props.actionWorkspaceId}
      sessionOptions={props.sessionOptions} companionActions={companionActions}
      mergedHeroActions={mergedHeroActions} todoActions={props.todoActions}
      subscribeChanges={subscribeChanges} capsuleRuntime={capsuleRuntime}
      conversationPending={hasCapsuleStatusReader ? liveCapsulePending : undefined}
      heroMilestones={heroMilestones} companionDrafts={companionDrafts}
      setCompanionDrafts={setCompanionDrafts} lifestyleRequest={lifestyleRequest}
      showPending={showPending}
      canRejectDraft={canRejectDraft} preferenceByFactId={preferenceByFactId}
      evolutionRecordById={evolutionRecordById} exportableRecords={exportableRecords}
      confirmContextKey={confirmContextKey} actions={actions} backup={backup}
      filters={{
        searchText, sourceFilter, categoryFilter, domainFilter, scopeFilter,
        historyStatusFilter, historySection, filtersOpen, setFiltersOpen, searchInputRef,
        memoryFiltered, historyFiltered, inheritedFilters,
        onSearchInputChange: handleSearchInputChange, onSourceFilterChange: handleSourceFilterChange,
        onDomainFilterSelect: handleDomainFilterSelect, onCategoryFilterSelect: handleCategoryFilterSelect,
        onScopeFilterSelect: handleScopeFilterSelect,
        onClearFilters: clearFilters, onJumpToSearch: jumpToSearch,
        onSelectHistoryStatus: handleSelectHistoryStatus, onHistorySectionChange: handleHistorySectionChange,
      }}
      manual={{
        manualOpen, manualTextRef, newText, setNewText, newExpiry, setNewExpiry, newCategory, setNewCategory,
        newScope, setNewScope, onToggleManualOpen: handleToggleManualOpen, onSubmitManualForm: handleSubmitManualForm,
      }}
      pagination={{ recentPage, setRecentPage, setPendingPage, setApprovedPage, setHistoryPage, setEvolutionPage }}
      capabilities={{
        canAcknowledgeEscalation: acknowledgeEscalation !== undefined,
        hasInspectHealth: inspectHealth !== undefined, hasRunDreamHygiene: runDreamHygiene !== undefined,
        hasReverifyRecord: reverifyRecord !== undefined,
        hasResolveConflictPair: resolveConflictPair !== undefined, hasRequestReview: requestReview !== undefined,
        hasVerifyLedger: verifyLedger !== undefined, hasRollbackCausalClosure: rollbackCausalClosure !== undefined,
        hasSetGrowthEnabled: setGrowthEnabled !== undefined, hasRemoveRecent: removeRecent !== undefined,
        hasUnshareRecent: unshareRecent !== undefined,
        hasSettlePendingSuggestions: settlePendingSuggestions !== undefined,
        hasDismissPendingSuggestions: dismissPendingSuggestions !== undefined,
        hasRecordStudyReview: recordStudyReview !== undefined,
        setPreference: props.setPreference, correct, correctWithIntent, unmuteForSession, forget, changeScope,
        promoteToGlobal, recordStudyReview, openStudyWorkbench, listProspectiveTriggers, addProspectiveTrigger,
        resolveProspectiveTrigger, snoozeProspectiveTrigger, removeProspectiveTrigger,
      }}
      hasStudyItems={hasStudyItems}
      onClearActionFailed={handleClearActionFailed}
      onBumpRevision={bumpRevision} onToggleSettings={handleToggleSettings}
      onOpenDiary={openDiary} onOpenLifestyleTab={openLifestyleTab} onOpenQqTab={handleOpenQqTab}
      onNavigateWithScrollTop={navigateWithScrollTop}
      onClosePopover={handleClosePopover} onCompactTabChange={handleCompactTabChange}
      onTogglePendingUpdates={handleTogglePendingUpdates} onOpenMemoryTab={handleOpenMemoryTab}
      onOpenTodosTab={handleOpenTodosTab}
    />
  ) : null

  const popoverFooter = !page && capsuleRuntime?.openStudio !== undefined ? (
    <div className={css.popoverFooter}>
      <button
        type="button"
        className={css.popoverStudioLink}
        onClick={() => {
          capsuleRuntime.openStudio?.(); setRequestedOpen(false); setMemoryOnlyPopover(false)
        }}
      >
        <span>{t('capsuleOpenStudio')}</span>
        <IconRightUpOutlineRegular size={14} />
      </button>
    </div>
  ) : null

  const panel = panelBody === null ? null : page
    ? <section ref={panelRef} data-avenlo-companion-page="" className={[css.panel, css.page].join(' ')} aria-label={heading}>{panelBody}</section>
    : (
      <div
        ref={panelRef}
        role="dialog"
        tabIndex={-1}
        aria-label={heading}
        onPointerDown={(event) => {
          // ActionMenu is portaled to body, outside the panel's DOM containment.
          if (!event.currentTarget.contains(event.target as Node)) event.stopPropagation()
        }}
        data-avenlo-liquid-glass="solid"
        className={[css.popoverSurface, css.panel].join(' ')}
        style={{ position: 'fixed', ...(externalPosition ?? position ?? HIDDEN_POPOVER_STYLE) }}
      >
        <div className={css.popoverInnerScroll}>{panelBody}</div>
        {popoverFooter !== null && <div className={css.popoverPinnedFooter}>{popoverFooter}</div>}
      </div>
    )

  if (page) return panel

  const headerBadgeCount = hasCapsuleStatusReader
    ? (liveCapsulePending === undefined ? 0 : liveCapsulePending.cues + liveCapsulePending.drafts)
    : (data?.pendingTotal ?? 0)

  return (
    <div ref={rootRef} className={css.root}>
      <MemoryEscalationStrip
        t={t}
        page={page}
        escalations={actions.escalations}
        ackingEscalations={actions.ackingEscalations}
        canAcknowledge={acknowledgeEscalation !== undefined}
        onAcknowledge={actions.handleAcknowledgeEscalation}
      />
      {!open && actions.escalations.length > 0 && actions.actionFailed && (
        <div className={css.alert} role="alert">
          <span>{t(actions.actionFailed.title)} {actions.actionFailed.detail}</span>
          <button type="button" className={css.inlineActionButton} onClick={handleClearActionFailed}>{t('close')}</button>
        </div>
      )}
      <span data-avenlo-memory-trigger="">
        <CompanionCapsuleTrigger
          t={t}
          triggerRef={triggerRef}
          open={open}
          busy={actions.busy}
          companionName={data?.persona?.name}
          silent={data?.current?.silent ?? data?.persona?.silent}
          moodValue={data?.current?.mood.label}
          badgeCount={headerBadgeCount}
          badgeBreakdown={hasCapsuleStatusReader ? liveCapsulePending : undefined}
          runtime={capsuleRuntime}
          onToggle={handleToggleCapsulePopover}
        />
      </span>
      {panel === null ? null : createPortal(panel, document.body)}
    </div>
  )
}
