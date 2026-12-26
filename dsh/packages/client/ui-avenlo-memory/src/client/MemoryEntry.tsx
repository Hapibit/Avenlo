/** The Session-header human entry; resource and review actions are supplied by the framework. */
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-resources/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type React from 'react'
import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import {
  Button,
  IconRefreshOutlineRegular,
  IconSearchOutlineRegular,
  Input,
  Tooltip,
  IconCloseOutlineRegular,
  IconPlusOutlineRegular,
  IconRightUpOutlineRegular,
  IconSlidersTwoOutlineRegular,
  IconWorkspaceTreeOutlineRegular,
  isDarwinDesktop,
  Tag,
  useDismissOnOutsidePointer,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { ActionMenu, isImeComposing, SelectMenu, useAbortableResource, useAnchoredPosition } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type { MemoryDraft, MemoryHealthReport, MemoryId, MemoryRecord } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  CompanionAttentionEscalation, CompanionEditDrafts, CompanionLifestyleTab, CompanionLifestyleTabRequest,
  CompanionRelationshipMilestone, CompanionSettingsSectionRequest, EntryActionResult, MemoryDueStudyReviewItem,
  MemoryEditDraft, MemoryEntryInjected, MemoryPageView, MemoryPendingSuggestionsSummary,
} from './types.ts'
import type { MemoryCategory, MemoryOwnerFilter, MemoryOwnerQuery, MemoryScope } from '@deepseek-ai/dsh-avenlo-memory/types'
import { memoryAddress, ownerMemoryAddress } from './resource.ts'
import { NS, type MemoryKey } from './locales.ts'
import { MemoryRecordRow } from './MemoryRecordRow.tsx'
import { buildEvolutionRecordLookup } from './MemoryEvolutionCard.tsx'
import { MemoryHistoryTabPanel } from './MemoryHistoryTabPanel.tsx'
import { defaultScopeKind, needsSensitiveConfirmation } from '@deepseek-ai/dsh-avenlo-memory/confirmation-policy'
import { CompanionSettings, personaBaseOf } from './CompanionSettings.tsx'
import { CompanionLifeHero } from './CompanionLifeHero.tsx'
import { CompanionPromises } from './CompanionPromises.tsx'
import { formatFriendlyMemoryError, downloadTextFile, pendingDraftReasonKey, readUploadedTextFile } from './ui-helpers.ts'
export { pendingDraftReasonKey }
import {
  MAX_MEMORY_BACKUP_BYTES, buildMemoryBackupFilename, buildMemoryJsonBackupFilename, deduplicateImportedMemories,
  exportMemoriesToJson, exportMemoriesToMarkdown, parseMemoryBackupJson,
  type MemoryExportLabels,
} from './memory-export.ts'
import {
  CATEGORY_FILTERS,
  DOMAIN_FILTER_LABELS,
  DOMAIN_FILTERS,
  FilteredEmpty,
  MEMORY_IMPORT_ERROR_KEYS,
  MemoryImportPreviewModal,
  Pagination,
  RECENT_PAGE_SIZE,
  SCOPE_FILTER_LABELS,
  SCOPE_FILTERS,
  type MemoryImportPreviewState,
} from './memory-entry-parts.tsx'
import { PersonalTodos } from './PersonalTodos.tsx'
import { CompanionLifestyle } from './CompanionLifestyle.tsx'
import { HomeTabs } from './HomeCard.tsx'
import { CompanionNavigation, OWNER_TAB_ORDER, SESSION_TAB_ORDER, type BookTab } from './CompanionNavigation.tsx'
import { AnimatedDisclosure } from './AnimatedDisclosure.tsx'
import { PendingMemoryUpdates } from './PendingMemoryUpdates.tsx'
import { MemoryHealthPanel } from './MemoryHealthPanel.tsx'
import { MemoryHygieneNotice, MemoryScenesBar } from './MemoryScenesBar.tsx'
import { CausalRippleAlertPanel } from './CausalRippleAlertPanel.tsx'
import { MemoryProspectivePanel } from './MemoryProspectivePanel.tsx'
import { launchMemoryGraphProjection } from './v4-actions.ts'
import { readCompanionDrafts, restoreCompanionDrafts, writeCompanionDrafts } from './companion-draft-storage.ts'
import { StudyReviewModal } from './StudyReviewModal.tsx'
import { CompanionCapsuleTrigger, SessionMemoryLensBar, type CompanionCapsuleRuntime } from './CompanionCapsule.tsx'
import css from './MemoryEntry.module.css'
import management from './MemoryManagement.module.css'

const EMPTY_DUE_STUDY_REVIEWS: readonly MemoryDueStudyReviewItem[] = []
const EMPTY_PENDING_SUGGESTIONS: MemoryPendingSuggestionsSummary = { count: 0, previews: [] }
const EMPTY_ESCALATIONS: readonly CompanionAttentionEscalation[] = []

/** Derived resource, locale and action shares used by this entry. */
export type MemoryEntryProps = Pick<PropsRuntime<'conversation.session.header.utilities'>, 'useResource'>
  & PropsLocale<typeof NS> & { presentation?: 'popover' | 'page'
    actionSessionId?: SessionId
    actionWorkspaceId?: Extract<MemoryScope, { kind: 'workspace' }>['workspaceId']
    sessionOptions?: readonly import('./types.ts').CompanionRootSessionOption[]
    heroActions?: Partial<import('./types.ts').CompanionHumanActions> | undefined
    requestReview?: (sessionId: SessionId, signal: AbortSignal) => Promise<{ text: string }>
    verifyLedger?: (signal: AbortSignal) => Promise<import('@deepseek-ai/dsh-avenlo-memory/types').MemoryLedgerReport>
    capsuleRuntime?: CompanionCapsuleRuntime | undefined }
  & ((InjectFace<MemoryEntryInjected> & { view?: 'session' }) | (InjectFace<Omit<MemoryEntryInjected, 'sessionId'>> & { view: 'owner'; reject?: (ids: MemoryId[], signal: AbortSignal) => Promise<EntryActionResult> }))

export function MemoryEntry(props: MemoryEntryProps): React.JSX.Element | null {
  const {
    t, useResource, review, remember, correct, correctWithIntent, forget, changeScope, undo, promoteToGlobal, reverifyRecord,
    listDueStudyReviews, recordStudyReview, listPendingSuggestions, settlePendingSuggestions, dismissPendingSuggestions,
    rollbackCausalClosure, inspectHealth, runDreamHygiene, setGrowthEnabled,
    removeRecent, unshareRecent, companionActions, requestReview, verifyLedger, capsuleRuntime, listEscalations,
    acknowledgeEscalation, listProspectiveTriggers, addProspectiveTrigger, resolveProspectiveTrigger,
    snoozeProspectiveTrigger, removeProspectiveTrigger, dismissRippleAlert, resolveConflictPair, loadGraphRecords,
    presentation = 'popover',
  } = props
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
  const [busy, setBusy] = useState(false)
  const [actionFailed, setActionFailed] = useState<{ title: MemoryKey; detail: string } | null>(null)
  const [feedback, setFeedback] = useState<MemoryKey | null>(null)
  const [reviewResult, setReviewResult] = useState<string | null>(null)
  const [ledgerReport, setLedgerReport] = useState<import('@deepseek-ai/dsh-avenlo-memory/types').MemoryLedgerReport | null>(null)
  const [healthReport, setHealthReport] = useState<MemoryHealthReport | null>(null)
  const [healthLoading, setHealthLoading] = useState(false)
  const [healthStaging, setHealthStaging] = useState(false)
  const [healthStagedNotice, setHealthStagedNotice] = useState<string | null>(null)
  const [healthError, setHealthError] = useState<string | null>(null)
  const [healthRevision, setHealthRevision] = useState(0)
  const [studyReviewOpen, setStudyReviewOpen] = useState(false)
  const [suggestionsBusy, setSuggestionsBusy] = useState(false)
  const healthStageController = useRef<AbortController | null>(null)
  const graphFetchController = useRef<AbortController | null>(null)
  const backupLoadController = useRef<AbortController | null>(null)
  const tRef = useRef(t)
  tRef.current = t
  const [confirmingObsolete, setConfirmingObsolete] = useState<{ id: MemoryId; key: string } | null>(null)
  const [requestedTab, setTab] = useState<BookTab>(page ? 'companion' : 'current')
  const [tabNavDir, setTabNavDir] = useState<'none' | 'forward' | 'backward'>('none')
  const tabOrder = page && owner ? OWNER_TAB_ORDER : SESSION_TAB_ORDER
  const prevTabIndexRef = useRef(tabOrder.indexOf(page ? 'companion' : 'current'))
  const selectTab = useCallback((next: BookTab): void => {
    const nextIdx = tabOrder.indexOf(next)
    const prevIdx = prevTabIndexRef.current
    if (nextIdx >= 0 && nextIdx !== prevIdx) {
      setTabNavDir(nextIdx > prevIdx ? 'forward' : 'backward')
      prevTabIndexRef.current = nextIdx
    } else {
      setTabNavDir('none')
    }
    setTab(next)
  }, [tabOrder])
  const [lifestyleRequest, setLifestyleRequest] = useState<CompanionLifestyleTabRequest | undefined>(undefined)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [companionSectionRequest, setCompanionSectionRequest] = useState<CompanionSettingsSectionRequest | undefined>(undefined)
  const tabId = useId()
  const [newText, setNewText] = useState('')
  const [newCategory, setNewCategory] = useState<MemoryCategory>('user_fact')
  const [searchText, setSearchText] = useState('')
  const [debouncedSearchText, setDebouncedSearchText] = useState('')
  const [sourceFilter, setSourceFilter] = useState<MemoryOwnerQuery['source']>('all')
  const [categoryFilter, setCategoryFilter] = useState<NonNullable<MemoryOwnerQuery['category']>>('all')
  const [domainFilter, setDomainFilter] = useState<NonNullable<MemoryOwnerQuery['domain']>>('all')
  const [sceneFilter, setSceneFilter] = useState<string>('all')
  const [scopeFilter, setScopeFilter] = useState<MemoryOwnerFilter>('all')
  const [historyStatusFilter, setHistoryStatusFilter] = useState<NonNullable<MemoryOwnerQuery['historyStatus']>>('all')
  const [historySection, setHistorySection] = useState<'changes' | 'evolutions'>('evolutions')
  const [filtersOpen, setFiltersOpen] = useState(false)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const [newScope, setNewScope] = useState<MemoryScope['kind'] | 'auto'>(owner ? 'global' : 'auto')
  const [drafts, setDrafts] = useState<ReadonlyMap<MemoryId, MemoryEditDraft>>(() => new Map())
  const [importanceDrafts, setImportanceDrafts] = useState<ReadonlyMap<MemoryId, { value: string }>>(() => new Map())
  const [companionDrafts, setCompanionDrafts] = useState<CompanionEditDrafts>({ identity: null, style: null, trait: '', traitEdit: null })
  const companionDraftStorageLoaded = useRef(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const action = useRef<AbortController | null>(null)
  const [refreshSpin, setRefreshSpin] = useState(false)
  const refreshTimer = useRef<number | null>(null)
  const [escalationRevision, setEscalationRevision] = useState(0)
  const [ackingEscalations, setAckingEscalations] = useState<ReadonlySet<string>>(() => new Set())
  const escalationAckControllers = useRef<Set<AbortController>>(new Set())
  const memoryImportInputRef = useRef<HTMLInputElement | null>(null)
  const mountedRef = useRef(true)
  const [importPreview, setImportPreview] = useState<MemoryImportPreviewState | null>(null)
  const [importReceipt, setImportReceipt] = useState<{
    readonly imported: number
    readonly drafts: number
  } | null>(null)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (refreshTimer.current !== null) window.clearTimeout(refreshTimer.current)
      for (const controller of escalationAckControllers.current) controller.abort()
      escalationAckControllers.current.clear()
      healthStageController.current?.abort()
      healthStageController.current = null
      graphFetchController.current?.abort()
      graphFetchController.current = null
      backupLoadController.current?.abort()
      backupLoadController.current = null
    }
  }, [])
  useEffect(() => {
    if (feedback === null) return
    const timer = window.setTimeout(() => { setFeedback(null) }, 3500)
    return () => { window.clearTimeout(timer) }
  }, [feedback])
  useEffect(() => {
    if (!page || requestedTab !== 'current') return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || event.repeat || !searchInputRef.current) return
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        searchInputRef.current.focus()
        searchInputRef.current.select()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown) }
  }, [page, requestedTab])
  const triggerRefresh = useCallback((): void => {
    setRevision(value => value + 1)
    setRefreshSpin(true)
    if (refreshTimer.current !== null) window.clearTimeout(refreshTimer.current)
    refreshTimer.current = window.setTimeout(() => { setRefreshSpin(false); refreshTimer.current = null }, 540)
  }, [])
  useEffect(() => {
    if (searchText === '') { setDebouncedSearchText(''); return }
    const timer = window.setTimeout(() => { setDebouncedSearchText(searchText) }, 200)
    return () => { window.clearTimeout(timer) }
  }, [searchText])
  const queryState: MemoryOwnerQuery = {
    text: debouncedSearchText, source: sourceFilter, category: categoryFilter,
    ...(domainFilter === 'all' ? {} : { domain: domainFilter }),
    ...(sceneFilter === 'all' ? {} : { scene: sceneFilter }),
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
  const tab = !hasCompanion && (requestedTab === 'companion' || requestedTab === 'lifestyle') ? 'current' : requestedTab
  const memoryFiltered = searchText.trim() !== '' || sourceFilter !== 'all'
    || categoryFilter !== 'all' || domainFilter !== 'all' || sceneFilter !== 'all' || scopeFilter !== 'all'
  const historyFiltered = memoryFiltered || historyStatusFilter !== 'all'
  const emptyLibrary = page && data !== undefined && data.memoryError === undefined && !historyFiltered
    && data.approvedTotal === 0 && data.pendingTotal === 0 && data.recent.length === 0
    && (healthReport?.summary.activeCount ?? 0) === 0
  const inheritedFilters = tab === 'history' && historyFiltered ? [
    sourceFilter === 'manual' ? t('sourceManual') : sourceFilter === 'conversation' ? t('sourceConversation') : null,
    categoryFilter !== 'all' ? t(categoryFilter) : null,
    domainFilter !== 'all' ? t(DOMAIN_FILTER_LABELS[domainFilter]) : null,
    scopeFilter !== 'all' ? t(SCOPE_FILTER_LABELS[scopeFilter]) : null,
    sceneFilter !== 'all' ? (data?.emergentScenes?.find(scene => scene.id === sceneFilter)?.label ?? sceneFilter) : null,
  ].filter(Boolean) : []
  const confirmContextKey = `${open ? '1' : '0'}|${tab}|${historySection}|${address}`
  const confirmingObsoleteId = confirmingObsolete?.key === confirmContextKey ? confirmingObsolete.id : null
  const evolutionRecordById = useMemo(() => buildEvolutionRecordLookup(data?.approved, data?.history), [data?.approved, data?.history])
  const resetListPages = useCallback(() => {
    setPendingPage(0); setApprovedPage(0); setRecentPage(0); setHistoryPage(0); setEvolutionPage(0)
  }, [])
  const handleCloseLedgerReport = useCallback(() => { setLedgerReport(null) }, [])
  const handleCloseReviewResult = useCallback(() => { setReviewResult(null) }, [])
  const handleSelectHistoryStatus = useCallback((status: NonNullable<MemoryOwnerQuery['historyStatus']>) => {
    setHistoryStatusFilter(status)
    resetListPages()
  }, [resetListPages])
  const clearFilters = useCallback(() => {
    setSearchText(''); setDebouncedSearchText(''); setSourceFilter('all'); setCategoryFilter('all'); setDomainFilter('all')
    setSceneFilter('all'); setScopeFilter('all'); setHistoryStatusFilter('all'); resetListPages()
  }, [resetListPages])
  useEffect(() => {
    if (inspectHealth === undefined || !open || tab !== 'current') return
    const controller = new AbortController()
    setHealthLoading(true)
    setHealthError(null)
    void inspectHealth(controller.signal).then(
      (report) => {
        if (controller.signal.aborted) return
        setHealthReport(report)
        setHealthLoading(false)
      },
      (error: unknown) => {
        if (controller.signal.aborted) return
        setHealthLoading(false)
        setHealthError(formatFriendlyMemoryError(error, tRef.current('healthLoadFailed')))
      },
    )
    return () => { controller.abort() }
  }, [open, tab, inspectHealth, revision, healthRevision, reviewSessionId])
  useEffect(() => {
    setHealthReport(null)
    setHealthStagedNotice(null)
    setHealthError(null)
    return () => {
      healthStageController.current?.abort()
      healthStageController.current = null
      setHealthStaging(false)
    }
  }, [reviewSessionId])
  const handleStageHygiene = useCallback((): void => {
    if (runDreamHygiene === undefined || healthStaging || busy) return
    healthStageController.current?.abort()
    const controller = new AbortController()
    healthStageController.current = controller
    setHealthStaging(true)
    setHealthError(null)
    setHealthStagedNotice(null)
    void runDreamHygiene(controller.signal).then(
      (result) => {
        if (controller.signal.aborted) return
        setHealthReport(result.report)
        setHealthStaging(false)
        if (result.stagedDrafts.length > 0) {
          setHealthStagedNotice(
            result.skippedExisting > 0
              ? tRef.current('healthStagedWithSkippedNotice', {
                count: result.stagedDrafts.length,
                skipped: result.skippedExisting,
              })
              : tRef.current('healthStagedDraftsNotice', { count: result.stagedDrafts.length }),
          )
          setPendingUpdatesExpanded(true)
          setRevision(value => value + 1)
        } else if (result.skippedExisting > 0) {
          setHealthStagedNotice(tRef.current('healthStagedAlreadyQueuedNotice'))
        } else {
          setHealthStagedNotice(tRef.current('healthStagedNothingNotice'))
        }
      },
      (error: unknown) => {
        if (controller.signal.aborted) return
        setHealthStaging(false)
        setHealthError(formatFriendlyMemoryError(error, tRef.current('healthStageFailed')))
      },
    ).finally(() => {
      if (healthStageController.current === controller) healthStageController.current = null
    })
  }, [busy, healthStaging, runDreamHygiene])
  const ready = resource.status === 'live' && data !== undefined && !busy
  const exportableRecords = useMemo(
    () => (data === undefined ? [] : data.approved.filter(record => record.status === 'active')),
    [data],
  )
  const loadFullActiveRecords = async (): Promise<
    | { readonly ok: true; readonly records: readonly MemoryRecord[] }
    | { readonly ok: false; readonly aborted: true }
    | { readonly ok: false; readonly aborted: false; readonly error: unknown }
  > => {
    if (data === undefined) return { ok: true, records: [] }
    if (loadGraphRecords === undefined) return { ok: true, records: exportableRecords }
    backupLoadController.current?.abort()
    const controller = new AbortController()
    backupLoadController.current = controller
    try {
      const loaded = await loadGraphRecords(controller.signal, Math.max(data.approvedTotal, 2_000))
      if (controller.signal.aborted || !mountedRef.current) return { ok: false, aborted: true }
      return { ok: true, records: loaded.filter(record => record.status === 'active') }
    } catch (error) {
      if (controller.signal.aborted || !mountedRef.current) return { ok: false, aborted: true }
      return { ok: false, aborted: false, error }
    } finally {
      if (backupLoadController.current === controller) backupLoadController.current = null
    }
  }
  const downloadBackupWithRecords = (format: 'markdown' | 'json', records: readonly MemoryRecord[]): void => {
    if (data === undefined || records.length === 0) return
    try {
      if (format === 'markdown') {
        const labels: MemoryExportLabels = {
          title: t('memoryBackupTitle'), exportedAt: t('memoryBackupExportedAt'),
          total: t('memoryBackupTotal'), empty: t('memoryBackupEmpty'),
          pinned: t('pinMemory'), created: t('memoryBackupCreated'), updated: t('memoryBackupUpdated'),
          domains: { project: t('memoryBackupDomainProject'), study: t('memoryBackupDomainStudy'), personal: t('memoryBackupDomainPersonal') },
          categories: { user_fact: t('user_fact'), ai_background: t('ai_background'), shared_experience: t('shared_experience') },
          scopes: { global: t('global'), workspace: t('workspace'), session: t('session') },
        }
        const markdown = exportMemoriesToMarkdown(records, {
          ...(data.preferences === undefined ? {} : { preferences: data.preferences }),
          labels,
        })
        downloadTextFile(buildMemoryBackupFilename(), markdown, 'text/markdown;charset=utf-8')
        setFeedback('memoryExported')
      } else {
        const json = exportMemoriesToJson(records, {
          ...(data.preferences === undefined ? {} : { preferences: data.preferences }),
        })
        downloadTextFile(buildMemoryJsonBackupFilename(), json, 'application/json;charset=utf-8')
        setFeedback('memoryJsonExported')
      }
    } catch (error) {
      const failureKey: MemoryKey = 'memoryExportFailed'
      setActionFailed({
        title: failureKey,
        detail: formatFriendlyMemoryError(error, t(failureKey)),
      })
    }
  }
  const runBackupExport = (format: 'markdown' | 'json'): void => {
    if (data === undefined || (exportableRecords.length === 0 && data.approvedTotal === 0 && !memoryFiltered)) return
    setActionFailed(null)
    setFeedback(null)
    setImportReceipt(null)
    if (loadGraphRecords === undefined) {
      downloadBackupWithRecords(format, exportableRecords)
      return
    }
    void loadFullActiveRecords().then((outcome) => {
      if (!mountedRef.current) return
      if (!outcome.ok) {
        if (outcome.aborted) return
        const failureKey: MemoryKey = 'memoryExportFailed'
        setActionFailed({ title: failureKey, detail: formatFriendlyMemoryError(outcome.error, t(failureKey)) })
        return
      }
      downloadBackupWithRecords(format, outcome.records)
    })
  }
  const exportMemoriesBackup = (): void => { runBackupExport('markdown') }
  const exportMemoriesJsonBackup = (): void => { runBackupExport('json') }
  const handleImportMemoryFile = async (event: React.ChangeEvent<HTMLInputElement>): Promise<void> => {
    const input = event.currentTarget
    const file = input.files?.[0]
    input.value = ''
    if (file === undefined) return
    const importFailureKey: MemoryKey = 'memoryImportFailed'
    setActionFailed(null)
    setFeedback(null)
    setImportReceipt(null)
    if (file.size > MAX_MEMORY_BACKUP_BYTES) {
      setActionFailed({ title: importFailureKey, detail: t('memoryImportErrorTooLarge') })
      return
    }
    const isMounted = (): boolean => mountedRef.current
    let rawText: string
    try {
      rawText = await readUploadedTextFile(file)
    } catch {
      if (!isMounted()) return
      setActionFailed({ title: importFailureKey, detail: t('memoryImportErrorReadFailed') })
      return
    }
    if (!isMounted()) return
    const parsed = parseMemoryBackupJson(rawText)
    if (!parsed.ok) {
      setActionFailed({
        title: importFailureKey,
        detail: t(MEMORY_IMPORT_ERROR_KEYS[parsed.errorCode]),
      })
      return
    }
    const existingOutcome = await loadFullActiveRecords()
    if (!isMounted()) return
    if (!existingOutcome.ok) {
      if (existingOutcome.aborted) return
      setActionFailed({ title: importFailureKey, detail: formatFriendlyMemoryError(existingOutcome.error, t(importFailureKey)) })
      return
    }
    const { unique, duplicates } = deduplicateImportedMemories(parsed.items, existingOutcome.records)
    setImportPreview({
      filename: file.name,
      unique,
      duplicateCount: duplicates.length,
      skippedInvalidCount: parsed.skippedCount,
    })
  }
  const [externalPosition, setExternalPosition] = useState<CSSProperties | null>(null)
  const [memoryOnlyPopover, setMemoryOnlyPopover] = useState(false)
  const lastDismissedAt = useRef(0)
  const position = useAnchoredPosition({ open: open && !page, anchorRef: triggerRef, panelRef, side: 'bottom', gap: 8, margin: 16 })
  useDismissOnOutsidePointer(rootRef, open && !page && importPreview === null && !studyReviewOpen, (next) => {
    if (!next) {
      lastDismissedAt.current = Date.now()
      setExternalPosition(null)
      setMemoryOnlyPopover(false)
    }
    setRequestedOpen(next)
  }, panelRef)
  useEffect(() => {
    if (page || owner || typeof window === 'undefined') return
    const onOpenMemory = (event: Event): void => {
      const detail = (event as CustomEvent<{
        readonly sessionId?: unknown
        readonly open?: unknown
        readonly mode?: unknown
        readonly anchorRect?: { readonly top?: number; readonly left?: number }
      } | undefined>).detail
      if (typeof detail?.sessionId === 'string' && detail.sessionId !== reviewSessionId) return
      if (detail?.open === false) {
        setRequestedOpen(false)
        setExternalPosition(null)
        setMemoryOnlyPopover(false)
        return
      }
      if (detail?.open === undefined && Date.now() - lastDismissedAt.current < 180) return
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
      setMemoryOnlyPopover(true)
      setPendingUpdatesExpanded(false)
      setFiltersOpen(false)
      setTab('current')
      focusManual.current = wantAdd
      if (wantAdd) {
        setManualOpen(true)
        setRequestedOpen(true)
        return
      }
      setManualOpen(false)
      setRequestedOpen(previous => (typeof detail?.open === 'boolean' ? detail.open : !previous))
    }
    window.addEventListener('avenlo:open-memory-entry', onOpenMemory)
    return () => { window.removeEventListener('avenlo:open-memory-entry', onOpenMemory) }
  }, [owner, page, reviewSessionId])
  useEffect(() => {
    if (page) return
    setRequestedOpen(false)
    setExternalPosition(null)
    setMemoryOnlyPopover(false)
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
  useEffect(() => () => { action.current?.abort() }, [])
  const subscribeChanges = props.subscribeChanges
  const hasCapsuleStatusReader = !page && !owner && capsuleRuntime?.readCapsuleStatus !== undefined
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
  }, [open, subscribeChanges, listEscalations, hasCapsuleStatusReader])
  const { data: liveCapsuleBadge } = useAbortableResource(
    async (signal) => {
      const readStatus = capsuleRuntime?.readCapsuleStatus
      if (readStatus === undefined) return 0
      const snapshot = await readStatus(reviewSessionId, signal)
      return (snapshot.cueStatus?.count ?? 0) + (snapshot.pendingDraftsCount ?? 0)
    },
    [capsuleRuntime, reviewSessionId, capsuleStatusRevision, revision],
    {
      enabled: hasCapsuleStatusReader,
      initialData: 0,
      resetOnDisable: true,
    },
  )
  const { data: dueStudyReviews, setData: setDueStudyReviews } = useAbortableResource<readonly MemoryDueStudyReviewItem[]>(
    signal => (listDueStudyReviews === undefined ? Promise.resolve(EMPTY_DUE_STUDY_REVIEWS) : listDueStudyReviews(signal, 10)),
    [listDueStudyReviews, revision],
    {
      enabled: open && listDueStudyReviews !== undefined,
      initialData: EMPTY_DUE_STUDY_REVIEWS,
      resetOnDisable: true,
      onError: () => { setDueStudyReviews(EMPTY_DUE_STUDY_REVIEWS) },
    },
  )
  const { data: pendingSuggestions, setData: setPendingSuggestions } = useAbortableResource<MemoryPendingSuggestionsSummary>(
    signal => (
      listPendingSuggestions === undefined || reviewSessionId === undefined
        ? Promise.resolve(EMPTY_PENDING_SUGGESTIONS)
        : listPendingSuggestions(reviewSessionId, signal)
    ),
    [listPendingSuggestions, reviewSessionId, revision],
    {
      enabled: open && reviewSessionId !== undefined && listPendingSuggestions !== undefined,
      initialData: EMPTY_PENDING_SUGGESTIONS,
      resetOnDisable: true,
      onError: () => { setPendingSuggestions(EMPTY_PENDING_SUGGESTIONS) },
    },
  )
  const loadHeroMilestones = mergedHeroActions.getLifeHeroSnapshot
  const { data: heroMilestones } = useAbortableResource<readonly CompanionRelationshipMilestone[] | undefined>(
    async signal => (loadHeroMilestones ? (await loadHeroMilestones(signal, reviewSessionId)).relationship.milestones : undefined),
    [loadHeroMilestones, reviewSessionId, revision],
    { enabled: open && page && owner && tab === 'lifestyle' && loadHeroMilestones !== undefined, initialData: undefined },
  )

  const handleAdoptSuggestions = useCallback((): void => {
    if (reviewSessionId === undefined || settlePendingSuggestions === undefined || suggestionsBusy) return
    setSuggestionsBusy(true)
    void performRef.current(async (signal) => {
      await settlePendingSuggestions(reviewSessionId, signal)
      if (!signal.aborted && mountedRef.current) {
        setPendingSuggestions({ count: 0, previews: [] })
      }
      return {}
    }, 'suggestionsAdoptedFeedback').finally(() => {
      if (mountedRef.current) setSuggestionsBusy(false)
    })
  }, [reviewSessionId, setPendingSuggestions, settlePendingSuggestions, suggestionsBusy])

  const handleDismissSuggestions = useCallback((): void => {
    if (reviewSessionId === undefined || dismissPendingSuggestions === undefined || suggestionsBusy) return
    setSuggestionsBusy(true)
    void performRef.current(async (signal) => {
      await dismissPendingSuggestions(reviewSessionId, signal)
      if (!signal.aborted && mountedRef.current) {
        setPendingSuggestions({ count: 0, previews: [] })
      }
      return {}
    }, 'suggestionsDismissedFeedback').finally(() => {
      if (mountedRef.current) setSuggestionsBusy(false)
    })
  }, [dismissPendingSuggestions, reviewSessionId, setPendingSuggestions, suggestionsBusy])

  const { data: escalations, setData: setEscalations } = useAbortableResource<readonly CompanionAttentionEscalation[]>(
    async signal => (
      listEscalations === undefined
        ? EMPTY_ESCALATIONS
        : (await listEscalations(reviewSessionId, signal)).filter(item => !item.suspended)
    ),
    [listEscalations, reviewSessionId, escalationRevision],
    {
      enabled: listEscalations !== undefined,
      initialData: EMPTY_ESCALATIONS,
      resetOnDisable: true,
      onError: () => { setEscalations(EMPTY_ESCALATIONS) },
    },
  )
  const handleAcknowledgeEscalation = (id: string) => {
    if (acknowledgeEscalation === undefined || ackingEscalations.has(id)) return
    const controller = new AbortController()
    escalationAckControllers.current.add(controller)
    setActionFailed(null)
    setAckingEscalations((previous) => {
      const next = new Set(previous)
      next.add(id)
      return next
    })
    void acknowledgeEscalation(id, controller.signal).then(
      (acknowledged) => {
        if (controller.signal.aborted) return
        if (acknowledged) {
          setEscalations(previous => previous.filter(item => item.id !== id))
          setEscalationRevision(value => value + 1)
        }
      },
      (error: unknown) => {
        if (controller.signal.aborted || !mountedRef.current) return
        console.debug('[avenlo-memory] acknowledge escalation failed:', error instanceof Error ? error.message : String(error))
        const failureKey: MemoryKey = 'reviewFailed'
        setActionFailed({
          title: failureKey,
          detail: formatFriendlyMemoryError(error, tRef.current(failureKey)),
        })
      },
    ).finally(() => {
      escalationAckControllers.current.delete(controller)
      if (!controller.signal.aborted) {
        setAckingEscalations((previous) => {
          if (!previous.has(id)) return previous
          const next = new Set(previous)
          next.delete(id)
          return next
        })
      }
    })
  }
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
  }, [data, companionDrafts])
  useEffect(() => {
    if (page || !open || importPreview !== null) return
    const node = panelRef.current
    if (node === null) return
    const onEscape = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== 'Escape' || isImeComposing(event)) return
      event.preventDefault(); event.stopPropagation(); setRequestedOpen(false); triggerRef.current?.focus()
    }
    node.addEventListener('keydown', onEscape)
    return () => { node.removeEventListener('keydown', onEscape) }
  }, [open, page, importPreview])

  const edit = useCallback((record: MemoryRecord) => {
    setDrafts((current) => {
      if (current.has(record.id)) return current
      const next = new Map(current)
      next.set(record.id, {
        text: record.text,
        expiry: record.expiresAt ?? '',
        baseText: record.text,
        baseExpiry: record.expiresAt ?? '',
        evolutionIntent: 'change',
      })
      return next
    })
  }, [])
  const changeDraft = useCallback((id: MemoryId, patch: Partial<Pick<MemoryEditDraft, 'text' | 'expiry' | 'evolutionIntent'>>) => {
    setDrafts((current) => {
      const draft = current.get(id)
      if (draft === undefined) return current
      const next = new Map(current); next.set(id, { ...draft, ...patch }); return next
    })
  }, [])
  const cancelDraft = useCallback((id: MemoryId) => {
    setDrafts((current) => { const next = new Map(current); next.delete(id); return next })
  }, [])
  const onChangeRecordImportance = useCallback((factId: MemoryId, value: string) => {
    setImportanceDrafts(previous => new Map(previous).set(factId, { value }))
  }, [])
  const onClearRecordImportance = useCallback((factId: MemoryId, submitted: string) => {
    setImportanceDrafts((previous) => {
      const currentDraft = previous.get(factId)
      if (currentDraft === undefined || currentDraft.value !== submitted) return previous
      const next = new Map(previous); next.delete(factId); return next
    })
  }, [])
  const perform = async (operation: (signal: AbortSignal) => Promise<EntryActionResult>, success: MemoryKey, question = false, failure: MemoryKey = 'reviewFailed'): Promise<EntryActionResult | undefined> => {
    if (action.current !== null) return undefined
    const controller = new AbortController()
    action.current = controller
    setBusy(true)
    setActionFailed(null); setFeedback(null); setImportReceipt(null)
    if (question) setQuestionHidden(true)
    try {
      const result = await operation(controller.signal)
      if (!controller.signal.aborted) {
        setFeedback(result.cancelled ? 'cancelled' : result.state === 'draft' ? 'draftSaved' : (result.feedbackKey ?? success))
        if (!result.cancelled) { setRevision(value => value + 1) }
        return result
      }
    } catch (error) {
      if (!controller.signal.aborted) setActionFailed({ title: failure, detail: formatFriendlyMemoryError(error, t(failure)) })
    } finally {
      if (!controller.signal.aborted) { setBusy(false); setQuestionHidden(false) }
      if (action.current === controller) action.current = null
    }
    return undefined
  }
  const performRef = useRef(perform)
  performRef.current = perform
  const performStable = useCallback<typeof perform>(
    (operation, success, question, failure) => performRef.current(operation, success, question, failure),
    [],
  )
  const preferenceByFactId = useMemo(
    () => new Map((data?.preferences ?? []).map(item => [item.factId, item])),
    [data?.preferences],
  )
  const jumpToSearch = useCallback((queryText: string) => {
    setSourceFilter('all'); setCategoryFilter('all'); setDomainFilter('all')
    setSceneFilter('all'); setScopeFilter('all'); setHistoryStatusFilter('all')
    setSearchText(queryText); setDebouncedSearchText(queryText); resetListPages()
  }, [resetListPages])
  const confirmImportMemories = useCallback((): void => {
    if (importPreview === null || importPreview.unique.length === 0 || !ready) return
    const candidates = importPreview.unique
    setImportPreview(null)
    const needsQuestion = !owner && candidates.some(
      item => needsSensitiveConfirmation(item.body)
        || (item.scopeKind === 'global' && defaultScopeKind(item.body) !== 'global'),
    )
    void performStable(async (signal) => {
      const isAborted = (): boolean => signal.aborted
      let imported = 0
      let draftsSaved = 0
      let cancelled = 0
      let failed = 0
      let firstError: unknown
      for (const item of candidates) {
        if (isAborted()) break
        try {
          const result = await remember(item.body, item.category, item.scopeKind, undefined, signal)
          if (isAborted()) break
          if (result.cancelled) {
            cancelled += 1
          } else if (result.state === 'draft') {
            draftsSaved += 1
          } else {
            imported += 1
          }
        } catch (error) {
          if (isAborted()) throw error
          failed += 1
          if (firstError === undefined) firstError = error
        }
      }
      if (isAborted()) return { cancelled: true }
      if (imported === 0 && draftsSaved === 0 && failed > 0) {
        throw firstError
      }
      if (imported === 0 && draftsSaved === 0 && cancelled > 0) {
        return { cancelled: true }
      }
      if (failed > 0) {
        const partialFailureKey: MemoryKey = 'memoryImportPartialFailed'
        setActionFailed({
          title: partialFailureKey,
          detail: formatFriendlyMemoryError(firstError, tRef.current('memoryImportFailed')),
        })
      }
      setImportReceipt({ imported, drafts: draftsSaved })
      return {
        feedbackKey: draftsSaved > 0 && imported === 0 ? 'draftSaved' : 'memoryImported',
      }
    }, 'memoryImported', needsQuestion, 'memoryImportFailed')
  }, [importPreview, owner, performStable, ready, remember])
  const hidden: CSSProperties = { visibility: 'hidden', left: 0, top: 0 }
  const heading = page && (hasCompanion || data === undefined) ? t('companionNavigation') : t('title')
  const recallBadge: { readonly label: string; readonly warning?: boolean } | null =
    data === undefined || (page && tab !== 'current' && tab !== 'history') ? null
      : data.embeddingMode === 'bailian'
        ? (data.bailianAuthorized === false ? { label: t('memoryBadgeBailianNoScope'), warning: true } : { label: t('memoryBadgeBailian') })
        : data.embeddingMode === 'remote'
          ? (data.remoteAuthorized === false ? { label: t('memoryBadgeRemoteNoScope'), warning: true } : { label: t('memoryBadgeRemote') })
          : data.embeddingMode === 'local' || data.recallMode === 'hybrid-configured' ? { label: t('memoryBadgeLocal') }
            : data.embeddingMode === 'lexical' || data.recallMode === 'keyword' ? { label: t('memoryBadgeLexical') } : null
  const recallStatus = recallBadge !== null && (
    <span className={css.recallStatus} data-tone={recallBadge.warning ? 'warning' : undefined}>{recallBadge.label}</span>
  )
  const subtitleFiltered = (tab === 'current' && memoryFiltered) || (tab === 'history' && historyFiltered)
  const pageSubtitle = data !== undefined && (tab === 'history' || tab === 'current')
    && (subtitleFiltered || data.historyTotal > 0 || data.evolutionTotal > 0)
    ? t(subtitleFiltered ? 'summaryLineFiltered' : 'summaryLine', { approved: data.approvedTotal, history: data.historyTotal, evolution: data.evolutionTotal })
    : null
  const escalationStrip = escalations.length === 0 ? null : (
    <div
      className={page ? css.escalationStripPage : css.escalationStrip}
      role="region"
      aria-label={t('escalationRegionLabel')}
    >
      {escalations.map((item) => {
        const acking = ackingEscalations.has(item.id)
        return (
          <div
            key={item.id}
            className={css.escalationItem}
            data-severity={item.severity}
            role="status"
          >
            <div className={css.escalationText}>
              <strong className={css.escalationTitle}>
                {item.title}
                {item.occurrences > 1 ? t('escalationCountSuffix', { count: item.occurrences }) : ''}
              </strong>
              {item.detail !== undefined && item.detail.trim() !== '' && (
                <span className={css.escalationDetail}>{item.detail}</span>
              )}
            </div>
            <button
              type="button"
              className={css.escalationAckBtn}
              disabled={acking || acknowledgeEscalation === undefined}
              onClick={() => { handleAcknowledgeEscalation(item.id) }}
            >
              {t(acking ? 'escalationAcking' : 'escalationAck')}
            </button>
          </div>
        )
      })}
    </div>
  )
  const scrollToTop = useCallback((): void => {
    const host = panelRef.current?.closest<HTMLElement>(`.${css.pageHost}`)
    if (host) host.scrollTop = 0
  }, [])
  const navigateWithScrollTop = useCallback((nextTab: BookTab): void => {
    selectTab(nextTab); setActionFailed(null); setFeedback(null); setImportReceipt(null)
    scrollToTop()
  }, [scrollToTop, selectTab])
  const openLifestyleTab = useCallback((targetTab: CompanionLifestyleTab): void => {
    navigateWithScrollTop('lifestyle')
    setLifestyleRequest(previous => ({ tab: targetTab, token: (previous?.token ?? 0) + 1 }))
  }, [navigateWithScrollTop])
  const openDiary = useCallback((): void => { openLifestyleTab('life') }, [openLifestyleTab])
  const openCompanionGrowth = useCallback((): void => {
    navigateWithScrollTop('companion')
    setSettingsOpen(true)
    setCompanionSectionRequest(previous => ({ section: 'growth', token: (previous?.token ?? 0) + 1 }))
  }, [navigateWithScrollTop])
  const bumpRevision = useCallback(() => { setRevision(value => value + 1) }, [])
  const handleToggleSettings = useCallback(() => {
    setSettingsOpen(prev => !prev)
    setCompanionSectionRequest(undefined)
    scrollToTop()
  }, [scrollToTop])
  const handleClosePopover = useCallback(() => {
    setRequestedOpen(false)
    setMemoryOnlyPopover(false)
    triggerRef.current?.focus()
  }, [])
  const handleCompactTabChange = useCallback((value: BookTab) => {
    selectTab(value); setFeedback(null); setImportReceipt(null); setActionFailed(null)
  }, [selectTab])
  const handleSearchInputChange = useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    setSearchText(event.currentTarget.value)
    resetListPages()
  }, [resetListPages])
  const handleSourceFilterChange = useCallback((id: NonNullable<MemoryOwnerQuery['source']>) => {
    setSourceFilter(id)
    resetListPages()
  }, [resetListPages])
  const handleLaunchMemoryGraph = useCallback(() => {
    const fallback = exportableRecords.length > 0 ? exportableRecords : (data?.approved ?? [])
    launchMemoryGraphProjection({
      approvedTotal: data?.approvedTotal ?? fallback.length,
      fallbackRecords: fallback,
      title: tRef.current('title'),
      loadGraphRecords,
      controllerRef: graphFetchController,
      isMounted: () => mountedRef.current,
    })
  }, [data?.approved, data?.approvedTotal, exportableRecords, loadGraphRecords])
  const handleSelectScene = useCallback((nextScene: string) => {
    setSceneFilter(nextScene)
    resetListPages()
  }, [resetListPages])
  const handleDeactivateRippleTarget = useCallback((targetId: MemoryId) => {
    void performStable(signal => forget([targetId], signal), 'rippleDeactivatedFeedback')
  }, [forget, performStable])
  const handleDismissRippleAlert = useCallback((alertId: string, targetRecordId?: MemoryId) => {
    if (dismissRippleAlert === undefined) return
    void performStable(async (signal) => {
      await dismissRippleAlert(alertId, signal, targetRecordId)
      setHealthRevision(v => v + 1)
      return {}
    }, 'rippleDismissedFeedback', false, 'rippleActionFailed')
  }, [dismissRippleAlert, performStable])
  const handleResolveConflict = useCallback((olderId: MemoryId, newerId: MemoryId, conflictAction: import('@deepseek-ai/dsh-avenlo-memory/types').ConflictArbitrationAction) => {
    if (resolveConflictPair === undefined) return
    void performStable(async (signal) => {
      await resolveConflictPair(olderId, newerId, conflictAction, signal)
      setHealthRevision(v => v + 1)
      return {}
    }, 'conflictResolvedFeedback', false, 'conflictArbitrateFailed')
  }, [performStable, resolveConflictPair])
  const handleRefreshHealth = useCallback(() => {
    setHealthStagedNotice(null)
    setHealthRevision(value => value + 1)
  }, [])
  const handleReverifyRecord = useCallback((id: MemoryId) => {
    if (reverifyRecord === undefined) return
    void performStable(signal => reverifyRecord(id, signal), 'reverifiedValid')
  }, [performStable, reverifyRecord])
  const handleResolveConflictKeepNewer = useCallback((olderId: MemoryId) => {
    void performStable(signal => forget([olderId], signal), 'forgotten')
  }, [forget, performStable])
  const handleOpenStudyReview = useCallback(() => { setStudyReviewOpen(true) }, [])
  const handleTriggerImportClick = useCallback(() => { memoryImportInputRef.current?.click() }, [])
  const handleUnshareRecentClick = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const id = event.currentTarget.dataset.noteId
    if (id !== undefined && unshareRecent !== undefined) {
      void performStable(signal => unshareRecent(id, signal), 'recentUnshared')
    }
  }, [performStable, unshareRecent])
  const handleRemoveRecentClick = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const id = event.currentTarget.dataset.noteId
    if (id !== undefined && removeRecent !== undefined) {
      void performStable(signal => removeRecent(id, signal), 'recentRemoved')
    }
  }, [performStable, removeRecent])
  const propsReject = props.view === 'owner' ? props.reject : undefined
  const approveDraftItem = useCallback((draft: MemoryDraft): void => {
    if (!owner && capsuleRuntime?.approveDraft !== undefined) {
      const approveRemote = capsuleRuntime.approveDraft
      void performStable(async (signal) => {
        await approveRemote(draft.id, signal)
        return {}
      }, 'reviewed')
      return
    }
    void performStable(signal => review([draft.id], signal), 'reviewed', !owner)
  }, [capsuleRuntime?.approveDraft, owner, performStable, review])
  const rejectDraftItem = useCallback((draft: MemoryDraft): void => {
    if (owner && propsReject !== undefined) {
      void performStable(signal => propsReject([draft.id], signal), 'reviewed')
      return
    }
    if (capsuleRuntime?.rejectDraft !== undefined) {
      const rejectRemote = capsuleRuntime.rejectDraft
      void performStable(async (signal) => {
        await rejectRemote(draft.id, signal)
        return {}
      }, 'reviewed')
    }
  }, [capsuleRuntime?.rejectDraft, owner, performStable, propsReject])
  const handleTogglePendingUpdates = useCallback(() => {
    setPendingUpdatesExpanded(prev => !(prev ?? (page && data?.pendingTotal === 1)))
  }, [data?.pendingTotal, page])
  const handleToggleManualOpen = useCallback(() => {
    setManualOpen((value) => {
      focusManual.current = !value
      return !value
    })
  }, [])
  const handleRequestReviewClick = useCallback(() => {
    if (requestReview === undefined || reviewSessionId === undefined) return
    void performStable(async (signal) => {
      const result = await requestReview(reviewSessionId, signal)
      if (signal.aborted) return {}
      const text = result.text.trim()
      setReviewResult(text === '' || text === '- 无' || text === '无' ? '' : text)
      return {}
    }, 'memoryReviewDone', false, 'memoryReviewFailed')
  }, [performStable, requestReview, reviewSessionId])
  const handleVerifyLedgerClick = useCallback(() => {
    if (verifyLedger === undefined) return
    void performStable(async (signal) => {
      const report = await verifyLedger(signal)
      if (signal.aborted) return {}
      setLedgerReport(report)
      return {}
    }, 'ledgerChecked', false, 'ledgerFailed')
  }, [performStable, verifyLedger])
  const handleHistorySectionChange = useCallback((value: 'changes' | 'evolutions') => {
    setHistorySection(value)
    if (value === 'evolutions' && historyStatusFilter !== 'all') {
      setHistoryStatusFilter('all')
      resetListPages()
    }
  }, [historyStatusFilter, resetListPages])
  const handleReverifyHistoryClick = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const id = event.currentTarget.dataset.recordId as MemoryId | undefined
    if (id !== undefined && reverifyRecord !== undefined) {
      void performStable(signal => reverifyRecord(id, signal), 'reverifiedValid')
    }
  }, [performStable, reverifyRecord])
  const handleConfirmObsoleteClick = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const id = event.currentTarget.dataset.recordId as MemoryId | undefined
    setConfirmingObsolete(null)
    if (id !== undefined) void performStable(signal => forget([id], signal), 'forgotten', false)
  }, [forget, performStable])
  const handleCancelObsoleteClick = useCallback(() => { setConfirmingObsolete(null) }, [])
  const handleRequestObsoleteClick = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const id = event.currentTarget.dataset.recordId as MemoryId | undefined
    if (id !== undefined) setConfirmingObsolete({ id, key: confirmContextKey })
  }, [confirmContextKey])
  const handleUndoEvolution = useCallback((id: string) => {
    void performStable(signal => undo(id, signal), 'undone')
  }, [performStable, undo])
  const handleRollbackCausalClosure = useCallback((targetId: string) => {
    if (rollbackCausalClosure === undefined) return
    void performStable(signal => rollbackCausalClosure(targetId, signal), 'causalRollbackDone')
  }, [performStable, rollbackCausalClosure])
  const handleOpenMemoryTab = useCallback(() => { navigateWithScrollTop('current') }, [navigateWithScrollTop])
  const handleOpenTodosTab = useCallback(() => { navigateWithScrollTop('todo') }, [navigateWithScrollTop])
  const handleGrowthEnabledChange = useCallback((enabled: boolean) => {
    if (setGrowthEnabled === undefined) return
    void performStable(signal => setGrowthEnabled(enabled, signal), enabled ? 'growthOn' : 'growthOff')
  }, [performStable, setGrowthEnabled])
  const handleCloseImportPreview = useCallback(() => { if (!busy) setImportPreview(null) }, [busy])
  const handleStudyRate = useCallback(async (id: MemoryId, rating: 1 | 2 | 3 | 4, signal: AbortSignal) => {
    if (recordStudyReview === undefined) return {}
    const res = await recordStudyReview(id, rating, signal)
    if (!signal.aborted && mountedRef.current) {
      setRevision(value => value + 1)
    }
    return res
  }, [recordStudyReview])
  const handleStudyCompleted = useCallback(() => {
    if (mountedRef.current) setRevision(value => value + 1)
  }, [])
  const handleStudyClose = useCallback(() => { setStudyReviewOpen(false) }, [])
  const handleToggleCapsulePopover = useCallback(() => {
    setExternalPosition(null)
    setMemoryOnlyPopover(false)
    setPendingUpdatesExpanded(true)
    setRequestedOpen(value => !value)
  }, [])
  const refreshControl = (
    <Tooltip label={t('refresh')} side="bottom" portal>
      <Button size="sm" variant="ghost" aria-label={t('refresh')} className={css.refreshButton}
        data-spinning={refreshSpin || resource.status === 'loading' ? 'true' : undefined} onClick={triggerRefresh}>
        <IconRefreshOutlineRegular size={16} />
      </Button>
    </Tooltip>
  )
  const activeFilterCount = [sourceFilter, domainFilter, categoryFilter, scopeFilter, sceneFilter].filter(item => item !== 'all').length
  const showPending = pendingUpdatesExpanded ?? (page && data?.pendingTotal === 1)
  const panelBody = open ? (
    <>
      {page ? (
        <CompanionNavigation
          t={t} title={tab === 'current' && data !== undefined ? t('title') : heading}
          owner={owner} tab={tab} tabId={tabId} hasCompanion={hasCompanion} settingsOpen={settingsOpen}
          dirty={companionDrafts.identity !== null || companionDrafts.style !== null
            || companionDrafts.trait !== '' || companionDrafts.traitEdit !== null}
          onSettings={handleToggleSettings}
          onDiary={openDiary} onSelect={navigateWithScrollTop}
        >
          {refreshControl}
        </CompanionNavigation>
      ) : <header className={css.header}>
        <div className={css.headerTop}>
          <div className={css.headerTitleGroup}>
            <strong>{t('title')}</strong>
            {(recallBadge?.warning || tab !== 'current' || emptyLibrary) && recallStatus}
          </div>
          <div className={css.homeHeaderActions}>
            {refreshControl}
            <Tooltip label={t('close')} side="bottom" portal>
              <Button size="sm" variant="ghost" aria-label={t('close')} className={css.refreshButton}
                onClick={handleClosePopover}>
                <IconCloseOutlineRegular size={17} />
              </Button>
            </Tooltip>
          </div>
        </div>
        <HomeTabs
          className={css.compactTabs}
          label={t('title')}
          value={tab}
          onChange={handleCompactTabChange}
          items={[
            { value: 'current', label: t('currentTab'), id: `${tabId}-current`, panelId: `${tabId}-current-panel` },
            { value: 'history', label: t('historyTab'), id: `${tabId}-history`, panelId: `${tabId}-history-panel` },
            ...!memoryOnlyPopover && hasCompanion
              ? [{ value: 'companion' as const, label: t('companionTab'), id: `${tabId}-companion`, panelId: `${tabId}-companion-panel` }]
              : [],
          ]}
        />
      </header>}
      <div className={page ? css.homeContent : css.popoverContent}>
        {page && (!owner || pageSubtitle !== null || recallBadge?.warning || (emptyLibrary && recallStatus)) && (
          <div className={css.pageMeta}>
            {!owner && <Tag tone="info">{t('global')}</Tag>}
            {pageSubtitle}
            {(recallBadge?.warning || emptyLibrary) && recallStatus}
          </div>
        )}
        {page && escalationStrip}
        {actionFailed && (
          <div className={css.alert} role="alert">
            <span>{t(actionFailed.title)} {actionFailed.detail}</span>
            <button type="button" className={css.inlineActionButton} onClick={() => { setActionFailed(null) }}>{t('close')}</button>
          </div>
        )}
        {!page && !owner && memoryOnlyPopover && tab === 'current'
          && reviewSessionId !== undefined && capsuleRuntime?.setSessionLens !== undefined && (
          <SessionMemoryLensBar
            t={t}
            sessionId={reviewSessionId}
            runtime={capsuleRuntime}
            compact
            onDataMutated={bumpRevision}
          />
        )}
        {tab === 'current' && !emptyLibrary && <div className={`${css.memoryTools} ${page ? css.toolsSurface : ''}`}>
          <div className={css.homeSearch}>
            <div className={css.searchField}>
              <Input
                ref={searchInputRef}
                className={css.searchInput ?? ''}
                icon={<IconSearchOutlineRegular size={16} />}
                type="search"
                aria-keyshortcuts={page ? 'Control+k Meta+k' : undefined}
                aria-label={t('searchMemory')}
                placeholder={t('searchMemory')}
                maxLength={256}
                value={searchText}
                onChange={handleSearchInputChange}
              />
              {page && searchText.length === 0 && (
                <kbd className={css.searchShortcut} aria-hidden="true">
                  {t(isDarwinDesktop() ? 'searchShortcutHint' : 'searchShortcutCtrl')}
                </kbd>
              )}
            </div>
            {owner && (
              <SelectMenu
                ariaLabel={t('memorySource')}
                value={sourceFilter}
                options={[
                  { value: 'all', label: t('sourceAll') },
                  { value: 'conversation', label: t('sourceConversation') },
                  { value: 'manual', label: t('sourceManual') },
                ]}
                className={css.sourceField}
                triggerClassName={css.sourceTrigger}
                listClassName={css.sourceMenu}
                onChange={handleSourceFilterChange}
              />
            )}
            <button type="button" className={css.mobileFilterToggle} aria-label={t('mobileFiltersLabel')}
              aria-expanded={filtersOpen} aria-controls={`${tabId}-filters`}
              onClick={() => { setFiltersOpen(value => !value) }}>
              <IconSlidersTwoOutlineRegular size={16} />
              <span>{t('mobileFiltersLabel')}</span>
              {activeFilterCount > 0 && <span className={css.filterCount}>{activeFilterCount}</span>}
            </button>
            <Tooltip label={t('viewMemoryGraphHint')} side="bottom" portal>
              <Button size="sm" variant="outline" disabled={!ready} className={css.graphButton} aria-label={t('viewMemoryGraphBtn')} data-avenlo-view-memory-graph=""
                onClick={handleLaunchMemoryGraph}>
                <IconWorkspaceTreeOutlineRegular size={16} />
                <span>{t('memoryGraphShort')}</span>
              </Button>
            </Tooltip>
          </div>
          <div className={css.filterMetaInline}>
            {data?.epistemicStatus !== undefined && data.epistemicStatus !== 'GROUNDED_HIGH' && (
              <Tag tone={data.epistemicStatus === 'CONFLICTING_EVIDENCE' ? 'warning' : 'info'}>
                {t(data.epistemicStatus === 'CONFLICTING_EVIDENCE'
                  ? 'epistemicConflicting'
                  : data.epistemicStatus === 'FORGOTTEN_TOMBSTONE' ? 'epistemicForgotten' : 'epistemicLowEvidence')}
              </Tag>
            )}
            {memoryFiltered && data !== undefined && data.approved.length > 0 &&
              <button type="button" className={css.filterClear} onClick={clearFilters}>{t('clearFilters')}</button>}
          </div>
          <div
            id={`${tabId}-filters`}
            role="group"
            aria-label={t('filterCurrent')}
            className={css.filterRibbonCollapse}
            data-open={filtersOpen}
          >
            <div className={css.filterRibbonInner}>
              <div className={css.filterRibbon}>
                <fieldset className={css.segmentedGroup} aria-label={t('filterDomain')}>
                  {DOMAIN_FILTERS.map(domain => <button key={domain} type="button" className={css.filterChip} aria-pressed={domainFilter === domain}
                    onClick={() => { setDomainFilter(domain); resetListPages() }}>{t(DOMAIN_FILTER_LABELS[domain])}</button>)}
                </fieldset>
                <fieldset className={css.segmentedGroup} aria-label={t('memoryCategory')}>
                  {CATEGORY_FILTERS.map(category => <button key={category} type="button" className={css.filterChip} aria-pressed={categoryFilter === category}
                    onClick={() => { setCategoryFilter(category); resetListPages() }}>{category === 'all' ? t('filterCategoryAll') : t(category)}</button>)}
                </fieldset>
                <fieldset className={css.segmentedGroup} aria-label={t('memoryFilter')}>
                  {SCOPE_FILTERS.map(scope => <button key={scope} type="button" className={css.filterChip} aria-pressed={scopeFilter === scope}
                    onClick={() => { setScopeFilter(scope); resetListPages() }}>{t(SCOPE_FILTER_LABELS[scope])}</button>)}
                </fieldset>
              </div>
              {data !== undefined && <MemoryScenesBar t={t} scenes={data.emergentScenes ?? []} selectedScene={sceneFilter}
                onSelectScene={handleSelectScene} />}
              {!recallBadge?.warning && recallStatus}
            </div>
          </div>
        </div>}

        {tab === 'current' && data !== undefined && (
          <>
            <MemoryHygieneNotice t={t}
              duplicatesCount={healthReport?.summary.duplicateClusterCount ?? 0}
              conflictsCount={healthReport?.summary.contradictionCount ?? 0}
              rippleAlerts={healthReport?.rippleAlerts ?? data.rippleAlerts ?? []}
              {...(runDreamHygiene === undefined ? {} : { onInspectHygiene: handleStageHygiene })}
              onJumpToText={jumpToSearch} />
            <CausalRippleAlertPanel t={t} busy={!ready}
              rippleAlerts={healthReport?.rippleAlerts ?? data.rippleAlerts ?? []}
              contradictions={page && inspectHealth !== undefined ? [] : (healthReport?.contradictions ?? [])}
              onDeactivateTarget={handleDeactivateRippleTarget}
              {...(dismissRippleAlert === undefined ? {} : { onDismissAlert: handleDismissRippleAlert })}
              onLocateText={jumpToSearch}
              {...(resolveConflictPair === undefined ? {} : { onResolveConflict: handleResolveConflict })} />
          </>
        )}
        {page && tab === 'current' && data !== undefined && inspectHealth !== undefined && (!emptyLibrary || healthError !== null) && (
          <MemoryHealthPanel t={t} report={healthReport} loading={healthLoading} staging={healthStaging} busy={busy}
            stagedNotice={healthStagedNotice} errorDetail={healthError}
            onRefresh={handleRefreshHealth}
            {...(runDreamHygiene === undefined ? {} : { onStageHygiene: handleStageHygiene })}
            {...(reverifyRecord === undefined ? {} : { onReverifyRecord: handleReverifyRecord })}
            onResolveConflictKeepNewer={handleResolveConflictKeepNewer}
            {...(resolveConflictPair === undefined ? {} : { onResolveConflict: handleResolveConflict })}
            onFilterTopic={jumpToSearch} />
        )}
        {tab === 'current' && dueStudyReviews.length > 0 && recordStudyReview !== undefined && (
          <section className={css.studyReviewBanner} aria-label={t('studyReviewModalTitle')} data-avenlo-study-review-entry="">
            <div className={css.studyReviewBannerCopy}>
              <strong className={css.studyReviewBannerTitle}>
                {t('studyReviewEntryBtn', { count: dueStudyReviews.length })}
              </strong>
              <span className={css.studyReviewBannerHint}>{t('studyReviewEntryHint')}</span>
            </div>
            <Button
              size="sm"
              variant="primary"
              disabled={!ready}
              onClick={handleOpenStudyReview}
            >
              {t('studyReviewStartBtn')}
            </Button>
          </section>
        )}
        {tab === 'current' && pendingSuggestions.count > 0 && reviewSessionId !== undefined && (
          <section
            className={css.suggestionsBanner}
            aria-label={t('suggestionsBannerTitle', { count: pendingSuggestions.count })}
            data-avenlo-memory-suggestions=""
          >
            <div className={css.suggestionsCopy}>
              <strong className={css.suggestionsTitle}>
                {t('suggestionsBannerTitle', { count: pendingSuggestions.count })}
              </strong>
              <span className={css.suggestionsHint}>{t('suggestionsBannerHint')}</span>
              {pendingSuggestions.previews.length > 0 && (
                <ul className={css.suggestionsPreviewList}>
                  {pendingSuggestions.previews.slice(0, 2).map(item => (
                    item.text.trim().length > 0
                      ? <li key={item.id} className={css.suggestionsPreviewItem}>{item.text}</li>
                      : null
                  ))}
                  {pendingSuggestions.count > 2 && (
                    <li className={css.suggestionsPreviewMore}>
                      {t('suggestionsMoreCount', { count: pendingSuggestions.count - 2 })}
                    </li>
                  )}
                </ul>
              )}
            </div>
            <div className={css.suggestionsActions}>
              {settlePendingSuggestions !== undefined && (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={!ready || suggestionsBusy}
                  onClick={handleAdoptSuggestions}
                >
                  {t(suggestionsBusy ? 'suggestionsAdoptingBtn' : 'suggestionsAdoptBtn')}
                </Button>
              )}
              {dismissPendingSuggestions !== undefined && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!ready || suggestionsBusy}
                  onClick={handleDismissSuggestions}
                >
                  {t('suggestionsDismissBtn')}
                </Button>
              )}
            </div>
          </section>
        )}
        {feedback && (
          <p className={css.feedback} role="status">
            {feedback === 'memoryImported' && importReceipt !== null
              ? importReceipt.drafts > 0
                ? t('memoryImportedSummary', { imported: importReceipt.imported, drafts: importReceipt.drafts })
                : t('memoryImportedCount', { count: importReceipt.imported })
              : t(feedback)}
          </p>
        )}
        {resource.status === 'failed' && <p className={css.alert} role="alert"><span>{t('failed')}</span> <button type="button" className={css.inlineActionButton} onClick={() => { setRevision(value => value + 1) }}>{t('retry')}</button></p>}
        {data?.memoryError !== undefined && (tab === 'current' || tab === 'history') && (
          <p className={css.alert} role="alert">
            <span>{t('memoryPartialFailed')}</span> {data.memoryError}{' '}
            <button type="button" className={css.inlineActionButton} onClick={() => { setRevision(value => value + 1) }}>{t('retry')}</button>
          </p>
        )}
        {data === undefined && resource.status !== 'failed' && <p className={css.statusLine} role="status">{t('loading')}</p>}
        {data !== undefined && tab !== 'lifestyle' && tab !== 'todo' && <div key={tab} role="tabpanel" id={`${tabId}-${tab}-panel`} aria-labelledby={`${tabId}-${tab}`} data-nav-dir={tabNavDir}>
          {tab === 'current' && (() => {
            const importBackup = page && (
              <Button size="sm" variant={emptyLibrary ? 'outline' : 'ghost'} className={css.portabilityButton}
                disabled={!ready} title={t('memoryImportHint')} onClick={handleTriggerImportClick}>
                {t('memoryImportAction')}
              </Button>
            )
            const manualForm = (
              <form className={`${css.composerForm} ${management.manualForm}`} onSubmit={(event) => {
                event.preventDefault()
                if (!ready || newText.trim() === '') return
                const confirms = !owner && (needsSensitiveConfirmation(newText) || (newScope === 'global' && defaultScopeKind(newText) !== 'global'))
                void perform(signal => remember(newText, newCategory, newScope === 'auto' ? undefined : newScope, undefined, signal), 'remembered', confirms).then((result) => {
                  if (result !== undefined && !result.cancelled) {
                    setNewText('')
                    setManualOpen(false)
                  }
                })
              }}>
                <div className={css.homeChoices} data-disabled={!ready || undefined}>
                  <div className={css.composerLegend}>{t('memoryCategory')}</div>
                  <div className={css.homeChoiceRow} role="radiogroup" aria-label={t('memoryCategory')}>
                    {(['user_fact', 'ai_background', 'shared_experience'] as const).map(category => (
                      <label className={css.homeChoiceItem} data-selected={newCategory === category} key={category}>
                        <input
                          type="radio"
                          name={`${tabId}-memory-category`}
                          checked={newCategory === category}
                          disabled={!ready}
                          onChange={() => { setNewCategory(category) }}
                        />
                        {t(category)}
                      </label>
                    ))}
                  </div>
                </div>
                <label className={css.homeField}><span>{t('memoryText')}</span><textarea ref={manualTextRef} className={css.textareaInput} rows={3} aria-label={`${t('manual')} · ${t('memoryText')}`} value={newText} onChange={(event) => { setNewText(event.currentTarget.value) }} disabled={!ready} /></label>
                <div className={`${css.composerActions} ${management.formActions}`}>
                  {!owner && <label className={css.scopeSelectLabel}>{t('scope')} <select className={css.selectInput} aria-label={t('manual') + t('scope')} value={newScope} disabled={!ready} onChange={(event) => { setNewScope(event.currentTarget.value as MemoryScope['kind'] | 'auto') }}>
                    <option value="auto">{t('automaticScope')}</option><option value="global">{t('global')}</option><option value="workspace">{t('workspace')}</option><option value="session">{t('session')}</option>
                  </select></label>}
                  <Button type="submit" variant="primary" disabled={!ready || newText.trim() === ''}>{t('save')}</Button>
                </div>
              </form>
            )
            const recentPages = Math.ceil(data.recent.length / RECENT_PAGE_SIZE)
            const safeRecentPage = recentPages === 0 ? 0 : Math.min(recentPage, recentPages - 1)
            const visibleRecent = data.recent.slice(safeRecentPage * RECENT_PAGE_SIZE, (safeRecentPage + 1) * RECENT_PAGE_SIZE)
            const recentContent = data.recent.length === 0 ? <p className={css.muted}>{t('emptyRecent')}</p> : <>
              <ul className={css.list}>{visibleRecent.map(note => <li key={note.id} className={management.recentRow}>
                <div className={management.recentContent}>
                  <span>{note.text}</span>
                  {note.sharing === 'shared' && <Tag tone="info">{t('recentShared')}</Tag>}
                </div>
                {(removeRecent !== undefined || (note.sharing === 'shared' && unshareRecent !== undefined)) && <div className={management.rowActions}>
                  {note.sharing === 'shared' && unshareRecent !== undefined && <Button size="sm" variant="outline" disabled={!ready} data-note-id={note.id} onClick={handleUnshareRecentClick}>{t('unshareRecent')}</Button>}
                  {removeRecent !== undefined && <Button size="sm" variant="outline" disabled={!ready} data-note-id={note.id} onClick={handleRemoveRecentClick}>{t('removeRecent')}</Button>}
                </div>}
              </li>)}</ul>
              <Pagination label={t('recent')} page={safeRecentPage} pages={recentPages} onPage={setRecentPage} t={t} />
            </>
            const canRejectDraft = (props.view === 'owner' && props.reject !== undefined) || capsuleRuntime?.rejectDraft !== undefined
            return <>
              {data.pending.length > 0 && <PendingMemoryUpdates
                data={data} t={t} ready={ready} expanded={showPending}
                onToggle={handleTogglePendingUpdates}
                onApprove={approveDraftItem} onReject={canRejectDraft ? rejectDraftItem : undefined}
                onPage={setPendingPage}
              />}
              <section className={`${css.memorySection} ${page ? css.sheetSection : ''}`} aria-label={t('approved')}>
                <div className={management.sectionHeading}>
                  <div className={css.ledgerTitle}>
                    <h3 className={management.sectionTitle}>{t(emptyLibrary ? 'memoryFirstTitle' : 'memorySavedHeading')}</h3>
                    {!emptyLibrary && <span className={css.count}>{t(memoryFiltered ? 'filteredResultCount' : 'resultCount', { count: data.approvedTotal })}</span>}
                  </div>
                  <div className={css.firstActions}>
                    {emptyLibrary && !manualOpen && importBackup}
                    <Button
                      size="sm"
                      variant={manualOpen ? 'ghost' : 'primary'}
                      className={management.manualCta}
                      aria-expanded={manualOpen}
                      onClick={handleToggleManualOpen}
                    >
                      {!manualOpen && <IconPlusOutlineRegular size={15} />}
                      {manualOpen ? t('cancelSettings') : t('manual')}
                    </Button>
                  </div>
                </div>
                {manualOpen && <div className={management.inlineManualWrap}>{manualForm}</div>}
                {data.approved.length === 0 ? (emptyLibrary && manualOpen ? null : memoryFiltered
                  ? <FilteredEmpty t={t} onClear={clearFilters} />
                  : <p className={css.muted}>{t('emptyApproved')}</p>) : <ul className={`${css.list} ${management.records}`}>
                  {data.approved.map(record => <MemoryRecordRow key={record.id} record={record} ready={ready} draft={drafts.get(record.id)}
                    preference={preferenceByFactId.get(record.factId)}
                    importanceDraft={importanceDrafts.get(record.factId)?.value}
                    onClearImportance={onClearRecordImportance}
                    onChangeImportance={onChangeRecordImportance}
                    {...props.setPreference === undefined ? {} : { setPreference: props.setPreference }}
                    onEdit={edit}
                    onChangeDraft={changeDraft}
                    onCancelDraft={cancelDraft}
                    t={t} correct={correct}
                    {...correctWithIntent === undefined ? {} : { correctWithIntent }}
                    forget={forget} changeScope={changeScope} perform={performStable} owner={owner}
                    {...promoteToGlobal === undefined ? {} : { promoteToGlobal }}
                    {...recordStudyReview === undefined ? {} : { recordStudyReview }}
                    {...props.actionWorkspaceId === undefined ? {} : { actionWorkspaceId: props.actionWorkspaceId }}
                    {...props.view === 'owner' ? {} : { currentSessionId: props.sessionId }} />)}
                </ul>}
                <Pagination label={t('approved')} page={data.approvedPage} pages={data.approvedPages} onPage={setApprovedPage} t={t} />
              </section>
              {data.recent.length > 0 && (page
                ? <section className={`${management.recent} ${css.sheetSection}`} aria-label={t('recent')}>
                  <div className={management.sectionHeading}><h3 className={management.sectionTitle}>{t('recent')}</h3></div>
                  {recentContent}
                </section>
                : <AnimatedDisclosure
                  className={management.recent ?? ''}
                  summaryClassName={management.sectionDisclosureTrigger ?? management.disclosureTrigger ?? ''}
                  label={t('recent')}
                >
                  {recentContent}
                </AnimatedDisclosure>)}
              {page && listProspectiveTriggers !== undefined && addProspectiveTrigger !== undefined
                && resolveProspectiveTrigger !== undefined && removeProspectiveTrigger !== undefined && (
                <MemoryProspectivePanel t={t} revision={revision}
                  {...(props.actionWorkspaceId === undefined ? {} : { workspaceId: props.actionWorkspaceId })}
                  listTriggers={listProspectiveTriggers} addTrigger={addProspectiveTrigger}
                  resolveTrigger={resolveProspectiveTrigger}
                  {...(snoozeProspectiveTrigger === undefined ? {} : { snoozeTrigger: snoozeProspectiveTrigger })}
                  removeTrigger={removeProspectiveTrigger} />
              )}
              {page && !emptyLibrary && <div className={css.portabilityBar}>
                <ActionMenu
                  label={t('memoryExportMenu')}
                  disabled={!ready || exportableRecords.length === 0}
                  triggerClassName={css.menuTrigger}
                  actions={[
                    { id: 'document', label: t('memoryExportAction'), run: exportMemoriesBackup },
                    { id: 'backup', label: t('memoryExportJsonAction'), run: exportMemoriesJsonBackup },
                  ]}
                />
                {importBackup}
              </div>}
              {page && <input
                ref={memoryImportInputRef}
                className={css.hiddenFileInput}
                type="file"
                accept=".json,application/json"
                tabIndex={-1}
                aria-label={t('memoryImportInputAria')}
                onChange={(event) => { void handleImportMemoryFile(event) }}
              />}
            </>
          })()}
          {tab === 'history' && (
            <MemoryHistoryTabPanel
              t={t}
              tabId={tabId}
              owner={owner}
              page={page}
              ready={ready}
              data={data}
              historyFiltered={historyFiltered}
              historySection={historySection}
              historyStatusFilter={historyStatusFilter}
              inheritedFilters={inheritedFilters}
              searchText={searchText}
              reviewSessionId={reviewSessionId}
              hasRequestReview={requestReview !== undefined}
              hasVerifyLedger={verifyLedger !== undefined}
              hasReverifyRecord={reverifyRecord !== undefined}
              ledgerReport={ledgerReport}
              reviewResult={reviewResult}
              confirmingObsoleteId={confirmingObsoleteId}
              confirmContextKey={confirmContextKey}
              evolutionRecordById={evolutionRecordById}
              hasRollbackCausalClosure={rollbackCausalClosure !== undefined}
              {...(companionActions === undefined ? {} : { companionActions })}
              canManageGrowth={hasCompanion && !memoryOnlyPopover}
              onSearchInputChange={handleSearchInputChange}
              onRequestReviewClick={handleRequestReviewClick}
              onVerifyLedgerClick={handleVerifyLedgerClick}
              onCloseLedgerReport={handleCloseLedgerReport}
              onCloseReviewResult={handleCloseReviewResult}
              onSelectHistoryStatus={handleSelectHistoryStatus}
              onClearFilters={clearFilters}
              onHistorySectionChange={handleHistorySectionChange}
              onHistoryPage={setHistoryPage}
              onEvolutionPage={setEvolutionPage}
              onReverifyHistoryClick={handleReverifyHistoryClick}
              onConfirmObsoleteClick={handleConfirmObsoleteClick}
              onCancelObsoleteClick={handleCancelObsoleteClick}
              onRequestObsoleteClick={handleRequestObsoleteClick}
              onUndoEvolution={handleUndoEvolution}
              onRollbackCausalClosure={handleRollbackCausalClosure}
              onEvolved={bumpRevision}
              onManageGrowth={openCompanionGrowth}
            />
          )}
          {tab === 'companion' && data.persona !== undefined && data.current !== undefined && <>
            {page && !settingsOpen && (
              <CompanionLifeHero
                t={t}
                persona={data.persona}
                current={data.current}
                approvedMemories={data.approved}
                recentNotes={data.recent}
                sessionId={reviewSessionId}
                sessionOptions={props.sessionOptions}
                actions={mergedHeroActions}
                {...(props.todoActions === undefined ? {} : { todoActions: props.todoActions })}
                dueStudyReviewCount={dueStudyReviews.length}
                {...(recordStudyReview === undefined ? {} : { onOpenStudyReview: handleOpenStudyReview })}
                {...(subscribeChanges === undefined ? {} : { subscribeChanges })}
                refreshToken={revision}
                onDataMutated={bumpRevision}
                onOpenMemory={handleOpenMemoryTab}
                {...(data.current.moodEnabled !== false && data.current.mood.reason.trim() !== ''
                  ? { moodReason: data.current.mood.reason }
                  : {})}
                {...(owner ? {
                  onOpenLifestyle: openDiary,
                  onOpenLifestyleTab: openLifestyleTab,
                  onOpenTodos: handleOpenTodosTab,
                } : {})}
              />
            )}
            {(!page || !owner || settingsOpen) && <CompanionSettings persona={data.persona} current={data.current} t={t} ready={ready}
              trialSessionId={props.view === 'owner' ? props.actionSessionId : props.sessionId}
              evolutionSessionId={props.view === 'owner' ? props.actionSessionId : props.sessionId}
              {...(companionSectionRequest === undefined ? {} : { requestedSection: companionSectionRequest })}
              hideSilentCard={page} hideMood={page} hideVitals={page}
              drafts={companionDrafts} setDrafts={setCompanionDrafts}
              {...companionActions === undefined ? {} : { actions: companionActions }}
              onCommitted={bumpRevision}
              {...setGrowthEnabled === undefined ? {} : { onGrowthEnabled: handleGrowthEnabledChange }} />}
          </>}
        </div>}
        {page && owner && (
          <div
            hidden={tab !== 'lifestyle'}
            role="tabpanel"
            id={`${tabId}-lifestyle-panel`}
            aria-labelledby={`${tabId}-lifestyle`}
            data-nav-dir={tab === 'lifestyle' ? tabNavDir : undefined}
          >
            <CompanionLifestyle active={tab === 'lifestyle' && data !== undefined} useResource={useResource} t={t}
              refreshKey={revision}
              requestedTab={lifestyleRequest}
              {...heroMilestones === undefined ? {} : { milestones: heroMilestones }}
              {...props.actionSessionId !== undefined ? { actionSessionId: props.actionSessionId } : {}}
              {...props.sessionOptions === undefined ? {} : { sessionOptions: props.sessionOptions }}
              {...companionActions === undefined ? {} : { companionActions }} />
          </div>
        )}
        {page && owner && (
          <div
            hidden={tab !== 'todo'}
            role="tabpanel"
            id={`${tabId}-todo-panel`}
            aria-labelledby={`${tabId}-todo`}
            data-nav-dir={tab === 'todo' ? tabNavDir : undefined}
          >
            <PersonalTodos active={tab === 'todo'} t={t} refreshKey={revision}
              {...subscribeChanges === undefined ? {} : { subscribeChanges }}
              {...props.todoActions === undefined ? {} : { actions: props.todoActions }} />
            <CompanionPromises active={tab === 'todo'} useResource={useResource} t={t} companionActions={companionActions}
              {...subscribeChanges === undefined ? {} : { subscribeChanges }}
              onPromisesChanged={bumpRevision}
              onManagePromises={openDiary} />
          </div>
        )}
        {!owner && tab === 'current' && manualOpen && <p className={css.hint}>{t('hint')}</p>}
        <MemoryImportPreviewModal
          importPreview={importPreview}
          busy={busy}
          ready={ready}
          t={t}
          onClose={handleCloseImportPreview}
          onConfirm={confirmImportMemories}
        />
        {recordStudyReview !== undefined && (
          <StudyReviewModal
            open={studyReviewOpen}
            t={t}
            items={dueStudyReviews}
            onRate={handleStudyRate}
            onCompleted={handleStudyCompleted}
            onClose={handleStudyClose}
          />
        )}
      </div>
    </>
  ) : null
  const popoverFooter = !page && capsuleRuntime?.openStudio !== undefined ? (
    <div className={css.popoverFooter}>
      <button
        type="button"
        className={css.popoverStudioLink}
        onClick={() => {
          capsuleRuntime.openStudio?.()
          setRequestedOpen(false)
          setMemoryOnlyPopover(false)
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
        style={{ position: 'fixed', ...(externalPosition ?? position ?? hidden) }}
      >
        <div className={css.popoverInnerScroll}>{panelBody}</div>
        {popoverFooter !== null && <div className={css.popoverPinnedFooter}>{popoverFooter}</div>}
      </div>
    )
  if (page) return panel
  const headerBadgeCount = hasCapsuleStatusReader
    ? liveCapsuleBadge
    : (data?.pendingTotal ?? 0)
  return <div ref={rootRef} className={css.root}>
    {escalationStrip}
    {!open && escalations.length > 0 && actionFailed && (
      <div className={css.alert} role="alert">
        <span>{t(actionFailed.title)} {actionFailed.detail}</span>
        <button type="button" className={css.inlineActionButton} onClick={() => { setActionFailed(null) }}>{t('close')}</button>
      </div>
    )}
    <span data-avenlo-memory-trigger="">
      <CompanionCapsuleTrigger
        t={t}
        triggerRef={triggerRef}
        open={open}
        busy={busy}
        companionName={data?.persona?.name}
        silent={data?.current?.silent ?? data?.persona?.silent}
        moodValue={data?.current?.mood.label}
        badgeCount={headerBadgeCount}
        runtime={capsuleRuntime}
        onToggle={handleToggleCapsulePopover}
      />
    </span>
    {panel === null ? null : createPortal(panel, document.body)}
  </div>
}
