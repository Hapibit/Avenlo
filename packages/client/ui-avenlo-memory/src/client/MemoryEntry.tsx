/** The Session-header human entry; resource and review actions are supplied by the framework. */
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-resources/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type React from 'react'
import { useDeferredValue, useEffect, useId, useMemo, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import {
  Button, IconChevronDownOutlineRegular, IconRefreshOutlineRegular, IconSearchOutlineRegular, Input,
  isDarwinDesktop, isImeComposing, StateDot,
  Menu, Modal, Tag, useAnchoredPosition, useDismissOnOutsidePointer,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { MemoryDraft, MemoryHealthReport, MemoryId, MemoryRecord } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { GrowthId } from '@deepseek-ai/dsh-avenlo-companion/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  CompanionAttentionEscalation,
  MemoryDueStudyReviewItem,
  MemoryEntryInjected,
  EntryActionResult,
  MemoryEditDraft,
  MemoryPendingSuggestionsSummary,
  CompanionEditDrafts,
  CompanionIdentityDraft,
  CompanionStyleDraft,
  CompanionPersonaBase,
  CompanionLifestyleTabRequest,
} from './types.ts'
import type { MemoryCategory, MemoryOwnerFilter, MemoryOwnerQuery, MemoryScope } from '@deepseek-ai/dsh-avenlo-memory/types'
import { memoryAddress, ownerMemoryAddress } from './resource.ts'
import { NS, type MemoryKey } from './locales.ts'
import { MemoryRecordRow, formatMemoryTime } from './MemoryRecordRow.tsx'
import { defaultScopeKind, needsSensitiveConfirmation } from '@deepseek-ai/dsh-avenlo-memory/confirmation-policy'
import { isCompanionStyle, isPlainRecord } from './companion-card.ts'
import { CompanionSettings, personaBaseOf, samePersonaIdentity, samePersonaStyle } from './CompanionSettings.tsx'
import { CompanionLifeHero } from './CompanionLifeHero.tsx'
import { CompanionPromises } from './CompanionPromises.tsx'
import { formatFriendlyMemoryError, downloadTextFile, readUploadedTextFile } from './ui-helpers.ts'
import {
  MAX_MEMORY_BACKUP_BYTES,
  buildMemoryBackupFilename,
  buildMemoryJsonBackupFilename,
  deduplicateImportedMemories,
  exportMemoriesToJson,
  exportMemoriesToMarkdown,
  parseMemoryBackupJson,
  type ImportedMemoryCandidate,
  type MemoryBackupParseErrorCode,
  type MemoryExportLabels,
} from './memory-export.ts'
import { PersonalTodos } from './PersonalTodos.tsx'
import { CompanionLifestyle } from './CompanionLifestyle.tsx'
import { ActionMenu } from './ActionMenu.tsx'
import { HomeTabs } from './HomeCard.tsx'
import { AnimatedDisclosure } from './AnimatedDisclosure.tsx'
import { MemoryHealthPanel } from './MemoryHealthPanel.tsx'
import { StudyReviewModal } from './StudyReviewModal.tsx'
import { CompanionCapsuleTrigger, SessionMemoryLensBar, type CompanionCapsuleRuntime } from './CompanionCapsule.tsx'
import { LiquidGlassSurface } from './LiquidGlassSurface.tsx'
import css from './MemoryEntry.module.css'
import management from './MemoryManagement.module.css'

const COMPANION_DRAFT_STORAGE_KEY = 'avenlo.companion.persona-drafts.v1'
/** Browser-session cache for per-card persona drafts; each expected base is that card's CAS revision. */
interface StoredCompanionDrafts {
  version: 1
  identity: CompanionIdentityDraft | null
  style: CompanionStyleDraft | null
  trait: string
  traitEdit: CompanionEditDrafts['traitEdit']
}
function isPersonaBase(value: unknown): value is CompanionPersonaBase {
  return isPlainRecord(value) && typeof value.name === 'string' && typeof value.description === 'string' && isCompanionStyle(value.style)
}
function storedIdentity(value: unknown): CompanionIdentityDraft | null {
  if (!isPlainRecord(value) || !isPersonaBase(value.expected) || !isPlainRecord(value.value)) return null
  const draft = value.value
  if (typeof draft.name !== 'string' || typeof draft.description !== 'string') return null
  return { expected: value.expected, value: { name: draft.name, description: draft.description } }
}
function storedStyle(value: unknown): CompanionStyleDraft | null {
  if (!isPlainRecord(value) || !isPersonaBase(value.expected) || !isCompanionStyle(value.value) || typeof value.words !== 'string') return null
  return { expected: value.expected, value: value.value, words: value.words }
}
function storedTraitEdit(value: unknown): CompanionEditDrafts['traitEdit'] | undefined {
  if (value === null) return null
  if (!isPlainRecord(value) || typeof value.id !== 'string' || typeof value.text !== 'string') return undefined
  return { id: value.id as GrowthId, text: value.text }
}
function storedDrafts(value: unknown): StoredCompanionDrafts | null {
  if (!isPlainRecord(value) || value.version !== 1) return null
  const identity = value.identity === null ? null : storedIdentity(value.identity)
  const style = value.style === null ? null : storedStyle(value.style)
  const traitEdit = storedTraitEdit(value.traitEdit)
  if ((value.identity !== null && identity === null) || (value.style !== null && style === null)
    || typeof value.trait !== 'string' || traitEdit === undefined) return null
  return { version: 1, identity, style, trait: value.trait, traitEdit }
}
function readCompanionDrafts(): StoredCompanionDrafts | null {
  try {
    const raw = window.sessionStorage.getItem(COMPANION_DRAFT_STORAGE_KEY)
    return raw === null ? null : storedDrafts(JSON.parse(raw))
  } catch {
    // The session cache is optional; malformed or blocked storage falls back to committed values.
    return null
  }
}
function writeCompanionDrafts(drafts: CompanionEditDrafts): void {
  try {
    if (drafts.identity === null && drafts.style === null && drafts.trait === '' && drafts.traitEdit === null) {
      window.sessionStorage.removeItem(COMPANION_DRAFT_STORAGE_KEY)
      return
    }
    const stored: StoredCompanionDrafts = { version: 1, ...drafts }
    window.sessionStorage.setItem(COMPANION_DRAFT_STORAGE_KEY, JSON.stringify(stored))
  } catch {
    // A blocked store only loses the optional session mirror; the in-memory draft remains.
  }
}
function restoreCompanionDrafts(stored: StoredCompanionDrafts, committed: CompanionPersonaBase): CompanionEditDrafts {
  return {
    identity: stored.identity !== null && samePersonaIdentity(stored.identity.expected, committed)
      ? { expected: committed, value: stored.identity.value } : null,
    style: stored.style !== null && samePersonaStyle(stored.style.expected, committed)
      ? { expected: committed, value: stored.style.value, words: stored.style.words } : null,
    trait: stored.trait,
    traitEdit: stored.traitEdit,
  }
}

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

function Pagination({ label, page, pages, onPage, t }: { label: string; page: number; pages: number; onPage: (page: number) => void; t: MemoryEntryProps['t'] }) {
  if (pages <= 1) return null
  return <nav className={css.pages} aria-label={label}>
    <Button size="sm" variant="outline" disabled={page === 0} onClick={() => { onPage(page - 1) }}>{t('previous')}</Button>
    <span>{t('page', { page: page + 1, pages })}</span>
    <Button size="sm" variant="outline" disabled={page + 1 >= pages} onClick={() => { onPage(page + 1) }}>{t('next')}</Button>
  </nav>
}

const RECENT_PAGE_SIZE = 10
const CATEGORY_FILTERS: readonly NonNullable<MemoryOwnerQuery['category']>[] = ['all', 'user_fact', 'ai_background', 'shared_experience']
const DOMAIN_FILTERS: readonly NonNullable<MemoryOwnerQuery['domain']>[] = ['all', 'daily', 'project', 'study']
const DOMAIN_FILTER_LABELS: Record<NonNullable<MemoryOwnerQuery['domain']>, MemoryKey> = {
  all: 'domainAll', daily: 'domainDaily', project: 'domainProject', study: 'domainStudy',
}
const SCOPE_FILTERS: readonly MemoryOwnerFilter[] = ['all', 'global', 'workspace', 'session']
const HISTORY_STATUS_FILTERS: readonly NonNullable<MemoryOwnerQuery['historyStatus']>[] = ['all', 'active', 'superseded', 'deleted', 'invalidated', 'expired', 'needs_reverify', 'stale_suspect']
const SCOPE_FILTER_LABELS: Record<MemoryOwnerFilter, MemoryKey> = {
  all: 'filterScopeAll', global: 'filterScopeGlobal', workspace: 'filterScopeWorkspace', session: 'filterScopeSession',
}
const HISTORY_STATUS_LABELS: Record<NonNullable<MemoryOwnerQuery['historyStatus']>, MemoryKey> = {
  all: 'filterAll', active: 'statusActive', superseded: 'statusSuperseded', deleted: 'statusDeleted', invalidated: 'statusInvalidated', expired: 'statusExpired', needs_reverify: 'statusNeedsReverify', stale_suspect: 'statusStaleSuspect',
}
const MEMORY_IMPORT_ERROR_KEYS: Readonly<Record<MemoryBackupParseErrorCode, MemoryKey>> = {
  'too-large': 'memoryImportErrorTooLarge',
  'invalid-json': 'memoryImportErrorInvalidJson',
  'unsupported-version': 'memoryImportErrorUnsupportedVersion',
  'invalid-items': 'memoryImportErrorInvalidItems',
  'too-many-items': 'memoryImportErrorTooManyItems',
}
const MEMORY_IMPORT_PREVIEW_CAP = 20

/** Distinguish an empty filtered result from an empty library and offer the shared reset. */
function FilteredEmpty({ t, onClear }: { t: MemoryEntryProps['t']; onClear: () => void }) {
  return <p className={css.filteredEmpty}>{t('filteredEmpty')}
    <button type="button" className={css.filterClear} onClick={onClear}>{t('clearFilters')}</button>
  </p>
}

/** Map a pending memory draft to its user-facing reason locale key. */
export function pendingDraftReasonKey(draft: MemoryDraft): MemoryKey {
  if (draft.draftReason === 'dream-hygiene') return 'pendingReasonDreamHygiene'
  if (draft.draftReason === 'concurrent-conflict') return 'pendingReasonConcurrentConflict'
  if (draft.draftReason === 'oscillation-frozen') return 'pendingReasonOscillationFrozen'
  if (draft.draftReason === 'tool-derived') return 'pendingReasonToolDerived'
  if (draft.source.kind === 'subagent-proposal') return 'pendingReasonSubagent'
  if (draft.replaces !== undefined || (draft.merge !== undefined && draft.merge.length > 0)) {
    return 'pendingReasonConflict'
  }
  if (
    draft.source.kind !== 'owner-ui'
    && (draft.source.sessionId.startsWith('avenlo-pet:') || draft.source.detail.includes('avenlo-pet'))
  ) {
    return 'pendingReasonPet'
  }
  if (needsSensitiveConfirmation(draft.text, draft.source.detail)) {
    return 'pendingReasonSensitive'
  }
  if (draft.scope?.kind === 'global' && defaultScopeKind(draft.text, draft.expiresAt) !== 'global') {
    return 'pendingReasonScopeUpgrade'
  }
  return 'pendingReasonReview'
}

/**
 * Read through the framework resource hook and open the existing human question card.
 * @param props - Framework-owned data and human action callbacks.
 * @returns the entry control.
 */
export function MemoryEntry(props: MemoryEntryProps): React.JSX.Element | null {
  const { t, useResource, review, remember, correct, forget, changeScope, undo, promoteToGlobal, reverifyRecord, listDueStudyReviews, recordStudyReview, listPendingSuggestions, settlePendingSuggestions, dismissPendingSuggestions, rollbackCausalClosure, inspectHealth, runDreamHygiene, scanLocalCardEdits, commitLocalCardEdits, setGrowthEnabled, removeRecent, unshareRecent, companionActions, requestReview, verifyLedger, capsuleRuntime, listEscalations, acknowledgeEscalation, presentation = 'popover' } = props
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
  const [pendingUpdatesExpanded, setPendingUpdatesExpanded] = useState(true)
  const [approvedPage, setApprovedPage] = useState(0)
  const [recentPage, setRecentPage] = useState(0)
  const [historyPage, setHistoryPage] = useState(0)
  const [evolutionPage, setEvolutionPage] = useState(0)
  const [revision, setRevision] = useState(0)
  const [capsuleStatusRevision, setCapsuleStatusRevision] = useState(0)
  const [liveCapsuleBadge, setLiveCapsuleBadge] = useState(0)
  const [manualOpen, setManualOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [actionFailed, setActionFailed] = useState<{ title: MemoryKey; detail: string } | null>(null)
  const [feedback, setFeedback] = useState<MemoryKey | null>(null)
  const [reviewResult, setReviewResult] = useState<string | null>(null)
  const [ledgerReport, setLedgerReport] = useState<import('@deepseek-ai/dsh-avenlo-memory/types').MemoryLedgerReport | null>(null)
  const [cardScanReport, setCardScanReport] = useState<import('./types.ts').MemoryLocalCardScanReport | null>(null)
  const [healthReport, setHealthReport] = useState<MemoryHealthReport | null>(null)
  const [healthLoading, setHealthLoading] = useState(false)
  const [healthStaging, setHealthStaging] = useState(false)
  const [healthStagedNotice, setHealthStagedNotice] = useState<string | null>(null)
  const [healthError, setHealthError] = useState<string | null>(null)
  const [healthRevision, setHealthRevision] = useState(0)
  const [dueStudyReviews, setDueStudyReviews] = useState<readonly MemoryDueStudyReviewItem[]>([])
  const [studyReviewOpen, setStudyReviewOpen] = useState(false)
  const [pendingSuggestions, setPendingSuggestions] = useState<MemoryPendingSuggestionsSummary>({ count: 0, previews: [] })
  const [suggestionsBusy, setSuggestionsBusy] = useState(false)
  const healthStageController = useRef<AbortController | null>(null)
  const tRef = useRef(t)
  tRef.current = t
  const [confirmingRollback, setConfirmingRollback] = useState<{ id: string; key: string } | null>(null)
  const [confirmingObsolete, setConfirmingObsolete] = useState<{ id: MemoryId; key: string } | null>(null)
  const [requestedTab, setTab] = useState<'current' | 'history' | 'companion' | 'lifestyle' | 'todo'>(page ? 'companion' : 'current')
  const [tabNavDir, setTabNavDir] = useState<'none' | 'forward' | 'backward'>('none')
  const tabOrder = ['current', 'history', 'companion', 'lifestyle', 'todo'] as const
  const prevTabIndexRef = useRef<number>(tabOrder.indexOf(page ? 'companion' : 'current'))
  const selectTab = (next: 'current' | 'history' | 'companion' | 'lifestyle' | 'todo'): void => {
    const nextIdx = tabOrder.indexOf(next)
    const prevIdx = prevTabIndexRef.current
    if (nextIdx >= 0 && nextIdx !== prevIdx) {
      setTabNavDir(nextIdx > prevIdx ? 'forward' : 'backward')
      prevTabIndexRef.current = nextIdx
    } else {
      setTabNavDir('none')
    }
    setTab(next)
  }
  const [lifestyleRequest, setLifestyleRequest] = useState<CompanionLifestyleTabRequest | undefined>(undefined)
  const tabId = useId()
  const [newText, setNewText] = useState('')
  const [newCategory, setNewCategory] = useState<MemoryCategory>('user_fact')
  const [searchText, setSearchText] = useState('')
  const [sourceFilter, setSourceFilter] = useState<MemoryOwnerQuery['source']>('all')
  const [categoryFilter, setCategoryFilter] = useState<NonNullable<MemoryOwnerQuery['category']>>('all')
  const [domainFilter, setDomainFilter] = useState<NonNullable<MemoryOwnerQuery['domain']>>('all')
  const [scopeFilter, setScopeFilter] = useState<MemoryOwnerFilter>('all')
  const [historyStatusFilter, setHistoryStatusFilter] = useState<NonNullable<MemoryOwnerQuery['historyStatus']>>('all')
  const [historySection, setHistorySection] = useState<'changes' | 'evolutions'>('changes')
  const [sourceMenuOpen, setSourceMenuOpen] = useState(false)
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false)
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
  const [escalations, setEscalations] = useState<readonly CompanionAttentionEscalation[]>([])
  const [escalationRevision, setEscalationRevision] = useState(0)
  const [ackingEscalations, setAckingEscalations] = useState<ReadonlySet<string>>(() => new Set())
  const escalationAckControllers = useRef<Set<AbortController>>(new Set())
  const memoryImportInputRef = useRef<HTMLInputElement | null>(null)
  const mountedRef = useRef(true)
  const [importPreview, setImportPreview] = useState<{
    readonly filename: string
    readonly unique: readonly ImportedMemoryCandidate[]
    readonly duplicateCount: number
    readonly skippedInvalidCount: number
  } | null>(null)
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
      if (event.defaultPrevented || event.isComposing || event.repeat) return
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        searchInputRef.current?.focus()
        searchInputRef.current?.select()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown) }
  }, [page, requestedTab])
  const triggerRefresh = (): void => {
    setRevision(value => value + 1)
    setRefreshSpin(true)
    if (refreshTimer.current !== null) window.clearTimeout(refreshTimer.current)
    refreshTimer.current = window.setTimeout(() => { setRefreshSpin(false); refreshTimer.current = null }, 540)
  }
  const deferredSearchText = useDeferredValue(searchText)
  const queryState: MemoryOwnerQuery = {
    text: deferredSearchText,
    source: sourceFilter,
    category: categoryFilter,
    ...(domainFilter === 'all' ? {} : { domain: domainFilter }),
    historyStatus: historyStatusFilter,
  }
  const address = !open ? '' : props.view === 'owner'
    ? ownerMemoryAddress(scopeFilter, pendingPage, approvedPage, historyPage, evolutionPage, revision, queryState)
    : memoryAddress(props.sessionId, pendingPage, approvedPage, historyPage, evolutionPage, revision, scopeFilter, queryState)
  const resource = useResource<'avenlomemory'>(address)
  const data = resource.value
  const hasCompanion = data?.persona !== undefined && data.current !== undefined
  const tab = !hasCompanion && (requestedTab === 'companion' || requestedTab === 'lifestyle') ? 'current' : requestedTab
  const memoryFiltered = searchText.trim() !== '' || sourceFilter !== 'all' || categoryFilter !== 'all' || domainFilter !== 'all' || scopeFilter !== 'all'
  const historyFiltered = memoryFiltered || historyStatusFilter !== 'all'
  const confirmContextKey = `${open ? '1' : '0'}|${tab}|${historySection}|${address}`
  const confirmingRollbackId = confirmingRollback?.key === confirmContextKey ? confirmingRollback.id : null
  const confirmingObsoleteId = confirmingObsolete?.key === confirmContextKey ? confirmingObsolete.id : null
  const resetListPages = () => {
    setPendingPage(0); setApprovedPage(0); setRecentPage(0); setHistoryPage(0); setEvolutionPage(0)
  }
  const clearFilters = () => {
    setSearchText(''); setSourceFilter('all'); setCategoryFilter('all'); setDomainFilter('all'); setScopeFilter('all'); setHistoryStatusFilter('all')
    resetListPages()
  }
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
  const handleStageHygiene = (): void => {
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
  }
  const ready = resource.status === 'live' && data !== undefined && !busy
  const exportableRecords = useMemo(
    () => (data === undefined ? [] : data.approved.filter(record => record.status === 'active')),
    [data],
  )
  const exportMemoriesBackup = (): void => {
    if (data === undefined || exportableRecords.length === 0) return
    setActionFailed(null)
    setFeedback(null)
    setImportReceipt(null)
    try {
      const labels: MemoryExportLabels = {
        title: t('memoryBackupTitle'),
        exportedAt: t('memoryBackupExportedAt'),
        total: t('memoryBackupTotal'),
        empty: t('memoryBackupEmpty'),
        pinned: t('pinMemory'),
        created: t('memoryBackupCreated'),
        updated: t('memoryBackupUpdated'),
        domains: {
          project: t('memoryBackupDomainProject'),
          study: t('memoryBackupDomainStudy'),
          personal: t('memoryBackupDomainPersonal'),
        },
        categories: {
          user_fact: t('user_fact'),
          ai_background: t('ai_background'),
          shared_experience: t('shared_experience'),
        },
        scopes: {
          global: t('global'),
          workspace: t('workspace'),
          session: t('session'),
        },
      }
      const markdown = exportMemoriesToMarkdown(exportableRecords, {
        ...(data.preferences === undefined ? {} : { preferences: data.preferences }),
        labels,
      })
      downloadTextFile(buildMemoryBackupFilename(), markdown, 'text/markdown;charset=utf-8')
      setFeedback('memoryExported')
    } catch (error) {
      const failureKey: MemoryKey = 'memoryExportFailed'
      setActionFailed({
        title: failureKey,
        detail: formatFriendlyMemoryError(error, t(failureKey)),
      })
    }
  }
  const exportMemoriesJsonBackup = (): void => {
    if (data === undefined || exportableRecords.length === 0) return
    setActionFailed(null)
    setFeedback(null)
    setImportReceipt(null)
    try {
      const json = exportMemoriesToJson(exportableRecords, {
        ...(data.preferences === undefined ? {} : { preferences: data.preferences }),
      })
      downloadTextFile(buildMemoryJsonBackupFilename(), json, 'application/json;charset=utf-8')
      setFeedback('memoryJsonExported')
    } catch (error) {
      const failureKey: MemoryKey = 'memoryExportFailed'
      setActionFailed({
        title: failureKey,
        detail: formatFriendlyMemoryError(error, t(failureKey)),
      })
    }
  }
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
    let rawText: string
    try {
      rawText = await readUploadedTextFile(file)
    } catch {
      if (!mountedRef.current) return
      setActionFailed({ title: importFailureKey, detail: t('memoryImportErrorReadFailed') })
      return
    }
    if (!mountedRef.current) return
    const parsed = parseMemoryBackupJson(rawText)
    if (!parsed.ok) {
      setActionFailed({
        title: importFailureKey,
        detail: t(MEMORY_IMPORT_ERROR_KEYS[parsed.errorCode]),
      })
      return
    }
    const { unique, duplicates } = deduplicateImportedMemories(parsed.items, exportableRecords)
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
      const vw = window.innerWidth
      const vh = window.innerHeight
      const width = Math.min(372, Math.max(260, vw - 32))
      const rect = detail?.anchorRect
      const left = rect !== undefined && typeof rect.left === 'number'
        ? (rect.left - width - 12 >= 16 ? rect.left - width - 12 : Math.min(Math.max(16, rect.left - width + 32), vw - width - 16))
        : Math.max(16, vw - width - 312)
      // Reserve bottom clearance (~24% viewport, 176..220px) so the fixed glass card stays cleanly above the composer.
      const composerClearance = Math.min(220, Math.max(176, Math.round(vh * 0.24)))
      const maxCardHeight = Math.min(520, Math.max(260, vh - 60 - composerClearance))
      const preferredTop = rect !== undefined && typeof rect.top === 'number' ? Math.max(60, rect.top - 104) : 60
      const top = Math.max(60, Math.min(preferredTop, Math.max(60, vh - composerClearance - maxCardHeight)))
      const maxHeight = Math.min(maxCardHeight, Math.max(260, vh - top - composerClearance))
      const wantAdd = detail?.mode === 'add'
      setExternalPosition({ left, top, maxHeight })
      setMemoryOnlyPopover(true)
      setMobileFiltersOpen(false)
      setTab('current')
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
  useEffect(() => {
    if (!hasCapsuleStatusReader) {
      setLiveCapsuleBadge(0)
      return
    }
    const controller = new AbortController()
    void capsuleRuntime.readCapsuleStatus(reviewSessionId, controller.signal).then(
      (snapshot) => {
        if (controller.signal.aborted) return
        const total = (snapshot.cueStatus?.count ?? 0) + (snapshot.pendingDraftsCount ?? 0)
        setLiveCapsuleBadge(total)
      },
      () => {
        // Ignore transient badge hydration failures so the header pill stays responsive.
      },
    )
    return () => { controller.abort() }
  }, [hasCapsuleStatusReader, capsuleRuntime, reviewSessionId, capsuleStatusRevision, revision])
  useEffect(() => {
    if (!open || listDueStudyReviews === undefined) {
      if (!open) setDueStudyReviews([])
      return
    }
    const controller = new AbortController()
    void listDueStudyReviews(controller.signal, 10).then(
      (items) => {
        if (!controller.signal.aborted && mountedRef.current) setDueStudyReviews(items)
      },
      () => {
        if (!controller.signal.aborted && mountedRef.current) setDueStudyReviews([])
      },
    )
    return () => { controller.abort() }
  }, [open, listDueStudyReviews, revision])

  useEffect(() => {
    if (!open || reviewSessionId === undefined || listPendingSuggestions === undefined) {
      if (!open || reviewSessionId === undefined) setPendingSuggestions({ count: 0, previews: [] })
      return
    }
    const controller = new AbortController()
    void listPendingSuggestions(reviewSessionId, controller.signal).then(
      (summary) => {
        if (!controller.signal.aborted && mountedRef.current) setPendingSuggestions(summary)
      },
      () => {
        if (!controller.signal.aborted && mountedRef.current) setPendingSuggestions({ count: 0, previews: [] })
      },
    )
    return () => { controller.abort() }
  }, [open, reviewSessionId, listPendingSuggestions, revision])

  const handleAdoptSuggestions = (): void => {
    if (reviewSessionId === undefined || settlePendingSuggestions === undefined || suggestionsBusy) return
    setSuggestionsBusy(true)
    void perform(async (signal) => {
      await settlePendingSuggestions(reviewSessionId, signal)
      if (!signal.aborted && mountedRef.current) {
        setPendingSuggestions({ count: 0, previews: [] })
      }
      return {}
    }, 'suggestionsAdoptedFeedback').finally(() => {
      if (mountedRef.current) setSuggestionsBusy(false)
    })
  }

  const handleDismissSuggestions = (): void => {
    if (reviewSessionId === undefined || dismissPendingSuggestions === undefined || suggestionsBusy) return
    setSuggestionsBusy(true)
    void perform(async (signal) => {
      await dismissPendingSuggestions(reviewSessionId, signal)
      if (!signal.aborted && mountedRef.current) {
        setPendingSuggestions({ count: 0, previews: [] })
      }
      return {}
    }, 'suggestionsDismissedFeedback').finally(() => {
      if (mountedRef.current) setSuggestionsBusy(false)
    })
  }

  useEffect(() => {
    if (listEscalations === undefined) {
      setEscalations([])
      return
    }
    const controller = new AbortController()
    void listEscalations(reviewSessionId, controller.signal).then(
      (items) => {
        if (!controller.signal.aborted) {
          setEscalations(items.filter(item => !item.suspended))
        }
      },
      () => {
        if (!controller.signal.aborted) setEscalations([])
      },
    )
    return () => { controller.abort() }
  }, [listEscalations, reviewSessionId, escalationRevision])
  const handleAcknowledgeEscalation = (id: string) => {
    if (acknowledgeEscalation === undefined || ackingEscalations.has(id)) return
    const controller = new AbortController()
    escalationAckControllers.current.add(controller)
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
      () => {
        // Keep the item visible if acknowledge fails so the user can retry.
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
      if (event.key !== 'Escape' || isImeComposing(event)) return
      event.preventDefault(); event.stopPropagation(); setRequestedOpen(false); triggerRef.current?.focus()
    }
    node.addEventListener('keydown', onEscape)
    return () => { node.removeEventListener('keydown', onEscape) }
  }, [open, page, importPreview])

  const edit = (record: MemoryRecord) => {
    setDrafts((current) => {
      if (current.has(record.id)) return current
      const next = new Map(current)
      next.set(record.id, { text: record.text, expiry: record.expiresAt ?? '', baseText: record.text, baseExpiry: record.expiresAt ?? '' })
      return next
    })
  }
  const changeDraft = (id: MemoryId, patch: Partial<Pick<MemoryEditDraft, 'text' | 'expiry'>>) => {
    setDrafts((current) => {
      const draft = current.get(id)
      if (draft === undefined) return current
      const next = new Map(current); next.set(id, { ...draft, ...patch }); return next
    })
  }
  const cancelDraft = (id: MemoryId) => {
    setDrafts((current) => { const next = new Map(current); next.delete(id); return next })
  }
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
  const confirmImportMemories = (): void => {
    if (importPreview === null || importPreview.unique.length === 0 || !ready) return
    const candidates = importPreview.unique
    setImportPreview(null)
    const needsQuestion = !owner && candidates.some(
      item => needsSensitiveConfirmation(item.body)
        || (item.scopeKind === 'global' && defaultScopeKind(item.body) !== 'global'),
    )
    void perform(async (signal) => {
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
          detail: formatFriendlyMemoryError(firstError, t('memoryImportFailed')),
        })
      }
      setImportReceipt({ imported, drafts: draftsSaved })
      return {
        feedbackKey: draftsSaved > 0 && imported === 0 ? 'draftSaved' : 'memoryImported',
      }
    }, 'memoryImported', needsQuestion, 'memoryImportFailed')
  }
  const hidden: CSSProperties = { visibility: 'hidden', left: 0, top: 0 }
  const heading = page && (hasCompanion || data === undefined) ? t('companionNavigation') : t('title')
  const recallBadge: { readonly label: string; readonly warning?: boolean } | null =
    data === undefined || (page && tab !== 'current' && tab !== 'history')
      ? null
      : data.embeddingMode === 'bailian'
        ? data.bailianAuthorized === false
          ? { label: t('memoryBadgeBailianNoScope'), warning: true }
          : { label: t('memoryBadgeBailian') }
        : data.embeddingMode === 'remote'
          ? data.remoteAuthorized === false
            ? { label: t('memoryBadgeRemoteNoScope'), warning: true }
            : { label: t('memoryBadgeRemote') }
          : data.embeddingMode === 'local' || data.recallMode === 'hybrid-configured'
            ? { label: t('memoryBadgeLocal') }
            : data.embeddingMode === 'lexical' || data.recallMode === 'keyword'
              ? { label: t('memoryBadgeLexical') }
              : null
  const recallStatus = recallBadge !== null && (
    <span className={css.recallStatus}>
      <StateDot state={recallBadge.warning ? 'warning' : 'done'} size={7} />
      {recallBadge.label}
    </span>
  )
  const pageSubtitle = tab === 'todo'
    ? t('heroTodoDescription')
    : tab === 'companion' || tab === 'lifestyle' || data === undefined
      ? t('companionDescription')
      : t('summaryLine', {
        approved: data.approvedTotal, history: data.historyTotal, evolution: data.evolutionTotal,
      })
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
  const panelBody = open ? (
    <>
      {page ? <>
        <header className={css.homeMasthead}>
          <div className={css.homeIdentity}>
            <div className={css.homeTitleBar}>
              <div className={css.homeTitleRow}>
                <h1>{heading}</h1>
                {!owner && <Tag tone="info">{t('global')}</Tag>}
                {recallStatus}
              </div>
              <div className={css.homeHeaderActions}>
                <Button size="sm" variant="outline" className={css.refreshButton} data-spinning={refreshSpin || resource.status !== 'live' ? 'true' : undefined} onClick={triggerRefresh}>
                  <IconRefreshOutlineRegular size={14} />
                  <span>{t('refresh')}</span>
                </Button>
              </div>
            </div>
            <small>{pageSubtitle}</small>
          </div>
        </header>
        <div className={css.homeNavBar}>
          <div className={css.homeNavInner}>
            <HomeTabs
              className={css.studioTabs}
              label={t('title')}
              value={tab}
              onChange={(value) => {
                selectTab(value); setFeedback(null); setImportReceipt(null); setActionFailed(null); setSourceMenuOpen(false)
              }}
              items={[
                { value: 'current', label: t('currentTab'), id: `${tabId}-current`, panelId: `${tabId}-current-panel` },
                { value: 'history', label: t('historyTab'), id: `${tabId}-history`, panelId: `${tabId}-history-panel` },
                ...hasCompanion
                  ? [{ value: 'companion' as const, label: t('companionTab'), id: `${tabId}-companion`, panelId: `${tabId}-companion-panel` }]
                  : [],
                ...owner && hasCompanion
                  ? [{
                    value: 'lifestyle' as const,
                    label: t('lifeLifestyleTab'),
                    id: `${tabId}-lifestyle`,
                    panelId: `${tabId}-lifestyle-panel`,
                  }]
                  : [],
                ...owner ? [{ value: 'todo' as const, label: t('todoTab'), id: `${tabId}-todo`, panelId: `${tabId}-todo-panel` }] : [],
              ]}
            />
          </div>
        </div>
      </> : <header className={css.header}>
        <div className={css.headerTop}>
          <div className={css.headerTitleGroup}>
            <strong>{t('title')}</strong>
            {recallStatus}
          </div>
          <div className={css.homeHeaderActions}>
            <Button size="sm" variant="ghost" onClick={() => { setRevision(value => value + 1) }}>{t('refresh')}</Button>
            <Button size="sm" variant="ghost" onClick={() => { setRequestedOpen(false); setMemoryOnlyPopover(false); triggerRef.current?.focus() }}>{t('close')}</Button>
          </div>
        </div>
        <HomeTabs
          className={css.compactTabs}
          label={t('title')}
          value={tab}
          onChange={(value) => {
            selectTab(value); setFeedback(null); setImportReceipt(null); setActionFailed(null); setSourceMenuOpen(false)
          }}
          items={[
            { value: 'current', label: t('currentTab'), id: `${tabId}-current`, panelId: `${tabId}-current-panel` },
            { value: 'history', label: t('historyTab'), id: `${tabId}-history`, panelId: `${tabId}-history-panel` },
            ...!memoryOnlyPopover && hasCompanion
              ? [{ value: 'companion' as const, label: t('companionTab'), id: `${tabId}-companion`, panelId: `${tabId}-companion-panel` }]
              : [],
          ]}
        />
      </header>}
      <div className={page ? css.homeContent : undefined}>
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
            onDataMutated={() => { setRevision(value => value + 1) }}
          />
        )}
        {tab === 'current' && <div className={`${css.memoryTools} ${page ? css.toolsSurface : ''}`}>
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
                onChange={(event) => {
                  setSearchText(event.currentTarget.value); resetListPages()
                }}
              />
              {page && searchText.length === 0 && (
                <kbd className={css.searchShortcut} aria-hidden="true">
                  {t(isDarwinDesktop() ? 'searchShortcutHint' : 'searchShortcutCtrl')}
                </kbd>
              )}
            </div>
            {owner && <div className={css.sourceField}>
              <Menu open={sourceMenuOpen} onClose={() => { setSourceMenuOpen(false) }} selectedId={sourceFilter} portal minWidthFromAnchor
                className={css.sourceMenu} items={[
                  { id: 'all', label: t('sourceAll') }, { id: 'conversation', label: t('sourceConversation') }, { id: 'manual', label: t('sourceManual') },
                ]} onSelect={(id) => {
                  if (id === 'all' || id === 'conversation' || id === 'manual') { setSourceFilter(id); resetListPages() }
                  setSourceMenuOpen(false)
                }} anchor={<button className={css.sourceTrigger} type="button" aria-label={t('memorySource')}
                  aria-describedby={`${tabId}-source-value`} aria-haspopup="menu" aria-expanded={sourceMenuOpen} onClick={() => { setSourceMenuOpen(value => !value) }}>
                  <span id={`${tabId}-source-value`}>{t(sourceFilter === 'all' ? 'sourceAll' : sourceFilter === 'conversation' ? 'sourceConversation' : 'sourceManual')}</span>
                  <IconChevronDownOutlineRegular size={14} />
                </button>} />
            </div>}
            <button
              type="button"
              className={css.mobileFilterToggle}
              aria-expanded={mobileFiltersOpen}
              onClick={() => { setMobileFiltersOpen(value => !value) }}
            >
              <span>{t('mobileFiltersLabel')}</span>
              {(domainFilter !== 'all' || categoryFilter !== 'all' || scopeFilter !== 'all') && (
                <span className={css.mobileFilterDot} aria-hidden="true" />
              )}
            </button>
            <div className={css.filterMetaInline}>
              {data !== undefined && <span>{t('resultCount', { count: data.approvedTotal })}</span>}
              {historyFiltered && data !== undefined && data.approved.length > 0
              && <button type="button" className={css.filterClear} onClick={clearFilters}>{t('clearFilters')}</button>}
            </div>
          </div>
          <div
            className={css.filterRibbonCollapse}
            data-mobile-open={mobileFiltersOpen ? 'true' : 'false'}
            data-popover-open={page || mobileFiltersOpen ? 'true' : 'false'}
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
            </div>
          </div>
        </div>}

        {page && tab === 'current' && data !== undefined && inspectHealth !== undefined && (
          <MemoryHealthPanel
            t={t}
            report={healthReport}
            loading={healthLoading}
            staging={healthStaging}
            busy={busy}
            stagedNotice={healthStagedNotice}
            errorDetail={healthError}
            onRefresh={() => {
              setHealthStagedNotice(null)
              setHealthRevision(value => value + 1)
            }}
            {...(runDreamHygiene === undefined ? {} : { onStageHygiene: handleStageHygiene })}
            {...(reverifyRecord === undefined ? {} : {
              onReverifyRecord: (id: MemoryId) => {
                void perform(signal => reverifyRecord(id, signal), 'reverifiedValid')
              },
            })}
            onResolveConflictKeepNewer={(olderId) => {
              void perform(signal => forget([olderId], signal), 'forgotten')
            }}
            onFilterTopic={(query) => {
              setSearchText(query)
              resetListPages()
            }}
          />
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
              onClick={() => { setStudyReviewOpen(true) }}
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
                <label className={css.homeField}><span>{t('memoryText')}</span><textarea className={css.textareaInput} rows={3} aria-label={`${t('manual')} · ${t('memoryText')}`} value={newText} onChange={(event) => { setNewText(event.currentTarget.value) }} disabled={!ready} /></label>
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
                  {note.sharing === 'shared' && unshareRecent !== undefined && <Button size="sm" variant="outline" disabled={!ready} onClick={() => {
                    void perform(signal => unshareRecent(note.id, signal), 'recentUnshared')
                  }}>{t('unshareRecent')}</Button>}
                  {removeRecent !== undefined && <Button size="sm" variant="outline" disabled={!ready} onClick={() => {
                    void perform(signal => removeRecent(note.id, signal), 'recentRemoved')
                  }}>{t('removeRecent')}</Button>}
                </div>}
              </li>)}</ul>
              <Pagination label={t('recent')} page={safeRecentPage} pages={recentPages} onPage={setRecentPage} t={t} />
            </>
            const recordLookup = new Map([...data.history, ...data.approved].map(record => [record.id, record]))
            const canRejectDraft = (props.view === 'owner' && props.reject !== undefined) || capsuleRuntime?.rejectDraft !== undefined
            const approveDraftItem = (draft: MemoryDraft): void => {
              if (props.view !== 'owner' && capsuleRuntime?.approveDraft !== undefined) {
                const approveRemote = capsuleRuntime.approveDraft
                void perform(async (signal) => {
                  await approveRemote(draft.id, signal)
                  return {}
                }, 'reviewed')
                return
              }
              void perform(signal => review([draft.id], signal), 'reviewed', !owner)
            }
            const rejectDraftItem = (draft: MemoryDraft): void => {
              if (props.view === 'owner' && props.reject !== undefined) {
                const rejectOwner = props.reject
                void perform(signal => rejectOwner([draft.id], signal), 'reviewed')
                return
              }
              if (capsuleRuntime?.rejectDraft !== undefined) {
                const rejectRemote = capsuleRuntime.rejectDraft
                void perform(async (signal) => {
                  await rejectRemote(draft.id, signal)
                  return {}
                }, 'reviewed')
              }
            }
            return <>
              {data.pending.length > 0 && (
                <section className={management.pendingUpdatesCard} aria-label={t('pendingUpdatesTitle')}>
                  <div className={management.pendingUpdatesHeader}>
                    <div className={management.pendingUpdatesTitleGroup}>
                      <h3 className={management.sectionTitle}>{t('pendingUpdatesTitle')}</h3>
                      <Tag tone="info">{String(data.pendingTotal)}</Tag>
                    </div>
                    <button
                      type="button"
                      className={management.pendingUpdatesToggle}
                      aria-expanded={pendingUpdatesExpanded}
                      onClick={() => { setPendingUpdatesExpanded(value => !value) }}
                    >
                      {t(pendingUpdatesExpanded ? 'pendingUpdatesCollapse' : 'pendingUpdatesExpand')}
                    </button>
                  </div>
                  {pendingUpdatesExpanded && (
                    <>
                      <ul className={`${css.list} ${management.pendingUpdatesList}`}>
                        {data.pending.map((draft) => {
                          const reasonKey = pendingDraftReasonKey(draft)
                          const replacedRecord = draft.replaces === undefined ? undefined : recordLookup.get(draft.replaces)
                          const conflictPeers = (draft.conflictPeerIds ?? [])
                            .map(peerId => recordLookup.get(peerId))
                            .filter((peer): peer is MemoryRecord => peer !== undefined)
                          return (
                            <li key={draft.id} className={management.pendingDraftItem}>
                              <p className={management.pendingDraftText}>{draft.text}</p>
                              {replacedRecord !== undefined && (
                                <p className={management.pendingReplaceHint}>
                                  {t('pendingReplacesPreview', { text: replacedRecord.text })}
                                </p>
                              )}
                              {conflictPeers.map(peer => (
                                <p key={peer.id} className={management.pendingReplaceHint}>
                                  {t('pendingConflictPeers', { text: peer.text })}
                                </p>
                              ))}
                              <div className={management.pendingDraftFooter}>
                                <div className={management.pendingMetaLine}>
                                  <Tag tone={reasonKey === 'pendingReasonConflict' || reasonKey === 'pendingReasonSensitive' || reasonKey === 'pendingReasonConcurrentConflict' || reasonKey === 'pendingReasonOscillationFrozen' ? 'warning' : 'info'}>
                                    {t(reasonKey)}
                                  </Tag>
                                  {draft.trustTier === 'T3_UNTRUSTED' && <Tag tone="warning">{t('trustUntrustedBadge')}</Tag>}
                                  <span className={management.source}>{t(draft.category)}</span>
                                  <span className={management.metaSep} aria-hidden="true">·</span>
                                  <span className={management.source}>{t(draft.scope?.kind ?? 'global')}</span>
                                  <span className={management.metaSep} aria-hidden="true">·</span>
                                  <span className={management.source}>{formatMemoryTime(draft.createdAt)}</span>
                                  {draft.source.detail.trim().length > 0 && <>
                                    <span className={management.metaSep} aria-hidden="true">·</span>
                                    <span className={management.source}>{draft.source.detail}</span>
                                  </>}
                                </div>
                                <div className={management.rowActions}>
                                  <button
                                    type="button"
                                    className={management.pendingApproveButton}
                                    disabled={!ready}
                                    onClick={() => { approveDraftItem(draft) }}
                                  >
                                    {t('pendingApproveAction')}
                                  </button>
                                  {canRejectDraft && (
                                    <button
                                      type="button"
                                      disabled={!ready}
                                      onClick={() => { rejectDraftItem(draft) }}
                                    >
                                      {t('pendingRejectAction')}
                                    </button>
                                  )}
                                </div>
                              </div>
                            </li>
                          )
                        })}
                      </ul>
                      <Pagination label={t('pendingUpdatesTitle')} page={data.pendingPage} pages={data.pendingPages} onPage={setPendingPage} t={t} />
                    </>
                  )}
                </section>
              )}
              <section className={`${css.memorySection} ${page ? css.sheetSection : ''}`} aria-label={t('approved')}>
                <div className={management.sectionHeading}>
                  <h3 className={management.sectionTitle}>{t('approved')}</h3>
                  <Button
                    size="sm"
                    variant="outline"
                    className={manualOpen ? undefined : management.manualCta}
                    aria-expanded={manualOpen}
                    onClick={() => { setManualOpen(value => !value) }}
                  >
                    {manualOpen ? t('cancelSettings') : t('manual')}
                  </Button>
                </div>
                {manualOpen && <div className={management.inlineManualWrap}>{manualForm}</div>}
                {data.approved.length === 0 ? (memoryFiltered
                  ? <FilteredEmpty t={t} onClear={clearFilters} />
                  : <p className={css.muted}>{t('emptyApproved')}</p>) : <ul className={`${css.list} ${management.records}`}>
                  {data.approved.map(record => <MemoryRecordRow key={record.id} record={record} ready={ready} draft={drafts.get(record.id)}
                    preference={data.preferences?.find(item => item.factId === record.factId)}
                    importanceDraft={importanceDrafts.get(record.factId)?.value}
                    clearImportance={(submitted) => { setImportanceDrafts((previous) => {
                      const currentDraft = previous.get(record.factId)
                      if (currentDraft === undefined || currentDraft.value !== submitted) return previous
                      const next = new Map(previous); next.delete(record.factId); return next
                    }) }}
                    changeImportance={(value) => { setImportanceDrafts(previous => new Map(previous).set(record.factId, { value })) }}
                    {...props.setPreference === undefined ? {} : { setPreference: props.setPreference }}
                    edit={() => { edit(record) }}
                    changeDraft={(patch) => { changeDraft(record.id, patch) }}
                    cancelDraft={() => { cancelDraft(record.id) }}
                    t={t} correct={correct} forget={forget} changeScope={changeScope} perform={perform} owner={owner}
                    {...promoteToGlobal === undefined ? {} : { promoteToGlobal }}
                    {...recordStudyReview === undefined ? {} : { recordStudyReview }}
                    {...props.actionWorkspaceId === undefined ? {} : { actionWorkspaceId: props.actionWorkspaceId }}
                    {...props.view === 'owner' ? {} : { currentSessionId: props.sessionId }} />)}
                </ul>}
                <Pagination label={t('approved')} page={data.approvedPage} pages={data.approvedPages} onPage={setApprovedPage} t={t} />
              </section>
              {page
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
                </AnimatedDisclosure>}
              {page && <div className={css.portabilityBar}>
                <ActionMenu
                  label={t('memoryExportMenu')}
                  disabled={!ready || exportableRecords.length === 0}
                  actions={[
                    { id: 'document', label: t('memoryExportAction'), run: exportMemoriesBackup },
                    { id: 'backup', label: t('memoryExportJsonAction'), run: exportMemoriesJsonBackup },
                  ]}
                />
                <Button
                  size="sm"
                  variant="ghost"
                  className={css.portabilityButton}
                  title={t('memoryImportHint')}
                  disabled={!ready}
                  onClick={() => { memoryImportInputRef.current?.click() }}
                >
                  {t('memoryImportAction')}
                </Button>
                <input
                  ref={memoryImportInputRef}
                  className={css.hiddenFileInput}
                  type="file"
                  accept=".json,application/json"
                  tabIndex={-1}
                  aria-label={t('memoryImportInputAria')}
                  onChange={(event) => { void handleImportMemoryFile(event) }}
                />
              </div>}
            </>
          })()}
          {tab === 'history' && (!owner && data.historyTotal === 0 && data.evolutionTotal === 0 && !historyFiltered
            ? <div className={management.emptyState}>
              <p className={management.emptyTitle}>{t('emptyHistory')}</p>
              <p className={management.emptyHint}>{t('emptyHistoryHint')}</p>
            </div>
            : <div className={css.historyGroups}>
              <HomeTabs label={t('historyTab')} value={historySection} onChange={(value) => {
                setHistorySection(value)
                if (value === 'evolutions' && historyStatusFilter !== 'all') { setHistoryStatusFilter('all'); resetListPages() }
              }} items={[
                { value: 'changes', label: `${t('changesTab')} ${data.historyTotal}`, id: `${tabId}-changes`, panelId: `${tabId}-changes-panel` },
                { value: 'evolutions', label: `${t('evolutionTab')} ${data.evolutionTotal}`, id: `${tabId}-evolutions`, panelId: `${tabId}-evolutions-panel` },
              ]} />
              {owner && <div className={`${css.memoryTools} ${page ? css.toolsSurface : ''}`}>
                <div className={css.homeSearch}>
                  <label className={css.searchField}><input className={css.textInput} type="search" aria-label={t('searchMemory')} placeholder={t('searchMemory')} maxLength={256} value={searchText} onChange={(event) => {
                    setSearchText(event.currentTarget.value); resetListPages()
                  }} /></label>
                  <Button size="sm" variant="outline" className={css.reviewButton} title={t('memoryReviewHint')} disabled={!ready || requestReview === undefined || reviewSessionId === undefined}
                    onClick={() => {
                      if (requestReview === undefined || reviewSessionId === undefined) return
                      void perform(async (signal) => {
                        const result = await requestReview(reviewSessionId, signal)
                        if (signal.aborted) return {}
                        const text = result.text.trim()
                        setReviewResult(text === '' || text === '- 无' || text === '无' ? '' : text)
                        return {}
                      }, 'memoryReviewDone', false, 'memoryReviewFailed')
                    }}>{t('memoryReviewAction')}</Button>
                  <Button size="sm" variant="outline" className={css.reviewButton} title={t('ledgerHint')} disabled={!ready || verifyLedger === undefined}
                    onClick={() => {
                      if (verifyLedger === undefined) return
                      void perform(async (signal) => {
                        const report = await verifyLedger(signal)
                        if (signal.aborted) return {}
                        setLedgerReport(report)
                        return {}
                      }, 'ledgerChecked', false, 'ledgerFailed')
                    }}>{t('ledgerAction')}</Button>
                  {scanLocalCardEdits !== undefined && (
                    <Button size="sm" variant="outline" className={css.reviewButton} title={t('scanLocalCardsHint')} disabled={!ready}
                      onClick={() => {
                        void perform(async (signal) => {
                          const report = await scanLocalCardEdits(signal)
                          if (signal.aborted) return {}
                          setCardScanReport(report)
                          return {}
                        }, 'ledgerChecked', false, 'ledgerFailed')
                      }}>{t('scanLocalCardsAction')}</Button>
                  )}
                </div>
                {cardScanReport !== null && <section className={css.reviewResult} aria-label={t('scanLocalCardsTitle')}>
                  <header><strong>{t('scanLocalCardsTitle')}</strong><button type="button" className={css.inlineActionButton} onClick={() => { setCardScanReport(null) }}>{t('memoryReviewClose')}</button></header>
                  {cardScanReport.bulkDeleteTripped && <p className={css.alert}>{t('scanBulkDeleteWarning')}</p>}
                  {cardScanReport.diffs.length === 0
                    ? <p>{t('scanLocalCardsEmpty')}</p>
                    : <>
                      <ul>
                        {cardScanReport.diffs.map(diff => (
                          <li key={`${diff.id}:${diff.kind}`}>
                            <code>{diff.cardPath}</code> ({diff.kind})
                            {diff.blockedReason !== undefined ? ` — ${diff.blockedReason}` : diff.newText !== undefined ? ` → ${diff.newText.slice(0, 80)}` : ''}
                          </li>
                        ))}
                      </ul>
                      {commitLocalCardEdits !== undefined && cardScanReport.diffs.some(d => d.blockedReason === undefined) && (
                        <Button size="sm" variant="primary" disabled={!ready} onClick={() => {
                          const safeDiffs = cardScanReport.diffs.filter(d => d.blockedReason === undefined)
                          void perform(async (signal) => {
                            await commitLocalCardEdits(safeDiffs, signal)
                            if (!signal.aborted) setCardScanReport(null)
                            return {}
                          }, 'localCardsSynced')
                        }}>{t('commitLocalCardsAction', { count: cardScanReport.diffs.filter(d => d.blockedReason === undefined).length })}</Button>
                      )}
                    </>}
                </section>}
                {ledgerReport !== null && <section className={css.reviewResult} aria-label={t('ledgerTitle')}>
                  <header><strong>{t('ledgerTitle')}</strong><button type="button" className={css.inlineActionButton} onClick={() => { setLedgerReport(null) }}>{t('memoryReviewClose')}</button></header>
                  {ledgerReport.ok
                    ? <p>{t('ledgerOk', { records: ledgerReport.records, drafts: ledgerReport.drafts, evolutions: ledgerReport.evolutions })}</p>
                    : <><p>{t('ledgerIssues', { count: ledgerReport.issues.length })}</p><ul>{ledgerReport.issues.map(issue => <li key={issue}>{issue}</li>)}</ul></>}
                </section>}
                {reviewResult !== null && <section className={css.reviewResult} aria-label={t('memoryReviewTitle')}>
                  <header><strong>{t('memoryReviewTitle')}</strong><button type="button" className={css.inlineActionButton} onClick={() => { setReviewResult(null) }}>{t('memoryReviewClose')}</button></header>
                  {reviewResult === '' ? <p>{t('memoryReviewEmpty')}</p> : <pre>{reviewResult}</pre>}
                </section>}
                {historySection === 'changes' && <div className={css.filterRow}>
                  <span className={css.filterLabel}>{t('historyStatus')}</span>
                  <fieldset className={css.segmentedGroup} aria-label={t('historyStatus')}>
                    {HISTORY_STATUS_FILTERS.map(status => <button key={status} type="button" className={css.filterChip} aria-pressed={historyStatusFilter === status}
                      onClick={() => { setHistoryStatusFilter(status); resetListPages() }}>{t(HISTORY_STATUS_LABELS[status])}</button>)}
                  </fieldset>
                </div>}
                {historyFiltered && <div className={css.filterMeta}>
                  <span>{t('resultCount', { count: historySection === 'changes' ? data.historyTotal : data.evolutionTotal })}</span>
                  {(historySection === 'changes' ? data.history.length > 0 : data.evolutions.length > 0)
                  && <button type="button" className={css.filterClear} onClick={clearFilters}>{t('clearFilters')}</button>}
                </div>}
              </div>}
              {historySection === 'changes'
                ? <section role="tabpanel" id={`${tabId}-changes-panel`} aria-labelledby={`${tabId}-changes`} className={`${css.memorySection} ${page ? css.sheetSection : ''}`}>
                  <div className={management.sectionHeading}><h3 className={management.sectionTitle}>{t('history')}</h3></div>
                  {data.history.length === 0 ? (historyFiltered
                    ? <FilteredEmpty t={t} onClear={clearFilters} />
                    : <div className={css.historyEmpty}>
                      <p className={management.emptyTitle}>{t('historyEmpty')}</p>
                      <p className={management.emptyHint}>{t('emptyHistoryHint')}</p>
                    </div>) : <ul className={`${css.list} ${management.timeline}`}>
                    {data.history.map(record => <li key={record.id} className={management.timelineItem} data-status={record.status}>
                      <p className={management.timelineText}>{record.text}</p>
                      <div className={management.historyMeta}>
                        <Tag>{t(record.category)}</Tag>
                        {record.proceduralSkill !== undefined && (
                          <Tag tone={record.proceduralSkill.outcome === 'failure_recovery' ? 'warning' : 'success'}>
                            {t(record.proceduralSkill.outcome === 'failure_recovery' ? 'skillBadgeRecovery' : 'skillBadgeSuccess')}
                          </Tag>
                        )}
                        <span>{t(record.status)}</span>
                        <span>{t(record.scope.kind)}</span>
                        <span>{formatMemoryTime(record.createdAt)}</span>
                        {record.validFrom !== undefined && <span>{t('validFromLabel', { at: formatMemoryTime(record.validFrom) })}</span>}
                        {record.validTo !== undefined && <span>{t('validToLabel', { at: formatMemoryTime(record.validTo) })}</span>}
                        <span>{t('useCount', { count: record.useCount })}</span>
                      </div>
                      <p className={management.source}>{t('source', { source: record.source.detail })}</p>
                      {(record.status === 'stale_suspect' || record.status === 'needs_reverify') && (
                        <div className={management.rowActions}>
                          {reverifyRecord !== undefined && confirmingObsoleteId !== record.id && (
                            <Button size="sm" variant="primary" disabled={!ready} onClick={() => {
                              void perform(signal => reverifyRecord(record.id, signal), 'reverifiedValid')
                            }}>{t('confirmStillValid')}</Button>
                          )}
                          {confirmingObsoleteId === record.id ? <>
                            <Button size="sm" variant="primary" disabled={!ready} onClick={() => {
                              setConfirmingObsolete(null)
                              void perform(signal => forget([record.id], signal), 'forgotten', false)
                            }}>{t('confirmMarkObsolete')}</Button>
                            <Button size="sm" variant="outline" disabled={!ready} onClick={() => {
                              setConfirmingObsolete(null)
                            }}>{t('cancelSettings')}</Button>
                          </> : <Button size="sm" variant="outline" disabled={!ready} onClick={() => {
                            setConfirmingObsolete({ id: record.id, key: confirmContextKey })
                          }}>{t('markObsolete')}</Button>}
                        </div>
                      )}
                    </li>)}
                  </ul>}
                  <Pagination label={t('history')} page={data.historyPage} pages={data.historyPages} onPage={setHistoryPage} t={t} />
                </section>
                : <section role="tabpanel" id={`${tabId}-evolutions-panel`} aria-labelledby={`${tabId}-evolutions`} className={`${css.memorySection} ${page ? css.sheetSection : ''}`}>
                  <div className={management.sectionHeading}><h3 className={management.sectionTitle}>{t('evolutions')}</h3></div>
                  {data.evolutions.length === 0 ? (historyFiltered
                    ? <FilteredEmpty t={t} onClear={clearFilters} />
                    : <small className={management.emptyHint}>{t('evolutionsEmpty')}</small>) : <ul className={`${css.list} ${management.timeline}`}>
                    {data.evolutions.map(entry => <li key={entry.id} className={management.timelineItem}>
                      <div className={management.evolutionHeading}>
                        <p className={management.timelineText}>{t(entry.kind === 'undo' ? 'undoKind' : entry.kind)} · {entry.summary}</p>
                        {entry.kind !== 'undo' && <button type="button" className={management.undoButton} disabled={!ready || entry.undone || entry.undoBlocked} title={entry.undone ? t('undoKind') : entry.undoBlocked ? t('undoBlocked') : undefined}
                          onClick={() => { void perform(signal => undo(entry.id, signal), 'undone') }}>{t('undo')}</button>}
                        {entry.kind !== 'undo' && rollbackCausalClosure !== undefined && entry.newIds[0] !== undefined && (
                          confirmingRollbackId === entry.id ? <>
                            <button type="button" className={management.undoButton} disabled={!ready || entry.undone}
                              onClick={() => {
                                setConfirmingRollback(null)
                                const targetId = entry.newIds[0]
                                if (targetId !== undefined) {
                                  void perform(signal => rollbackCausalClosure(targetId, signal), 'causalRollbackDone')
                                }
                              }}>{t('confirmCausalRollback')}</button>
                            <button type="button" className={management.undoButton} disabled={!ready}
                              onClick={() => { setConfirmingRollback(null) }}>{t('cancelSettings')}</button>
                          </> : <button type="button" className={management.undoButton} disabled={!ready || entry.undone}
                            onClick={() => { setConfirmingRollback({ id: entry.id, key: confirmContextKey }) }}>{t('causalRollbackAction')}</button>
                        )}
                      </div>
                      <div className={management.historyMeta}>
                        <span>{formatMemoryTime(entry.at)}</span>
                        <span>{t('evolutionImpact', { old: entry.oldIds.length, new: entry.newIds.length })}</span>
                      </div>
                      {entry.before.length > 0 && <AnimatedDisclosure className={management.disclosure ?? ''} summaryClassName={management.disclosureTrigger ?? ''} label={t('beforeChange')}>
                        <ul className={management.beforeList}>{entry.before.map(record => <li key={record.id}>{record.text}</li>)}</ul>
                      </AnimatedDisclosure>}
                    </li>)}
                  </ul>}
                  <Pagination label={t('evolutions')} page={data.evolutionPage} pages={data.evolutionPages} onPage={setEvolutionPage} t={t} />
                </section>}
            </div>)}
          {tab === 'companion' && data.persona !== undefined && data.current !== undefined && <>
            {page && (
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
                {...(recordStudyReview === undefined ? {} : { onOpenStudyReview: () => { setStudyReviewOpen(true) } })}
                {...(subscribeChanges === undefined ? {} : { subscribeChanges })}
                refreshToken={revision}
                onDataMutated={() => { setRevision(value => value + 1) }}
                onOpenMemory={() => { selectTab('current') }}
                {...(owner ? {
                  onOpenLifestyle: () => {
                    selectTab('lifestyle')
                    setLifestyleRequest(previous => ({ tab: 'life', token: (previous?.token ?? 0) + 1 }))
                  },
                  onOpenTodos: () => {
                    selectTab('todo')
                  },
                } : {})}
              />
            )}
            <CompanionSettings persona={data.persona} current={data.current} t={t} ready={ready}
              trialSessionId={props.view === 'owner' ? props.actionSessionId : props.sessionId}
              evolutionSessionId={props.view === 'owner' ? props.actionSessionId : props.sessionId}
              hideSilentCard={page}
              hideMood={page}
              hideVitals={page}
              drafts={companionDrafts} setDrafts={setCompanionDrafts}
              {...companionActions === undefined ? {} : { actions: companionActions }}
              onCommitted={() => { setRevision(value => value + 1) }}
              {...setGrowthEnabled === undefined ? {} : { onGrowthEnabled: (enabled: boolean) => {
                void perform(signal => setGrowthEnabled(enabled, signal), enabled ? 'growthOn' : 'growthOff')
              } }} />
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
              {...props.todoActions === undefined ? {} : { actions: props.todoActions }} />
            <CompanionPromises active={tab === 'todo'} useResource={useResource} t={t} companionActions={companionActions} />
          </div>
        )}
        {!owner && <p className={css.hint}>{t('hint')}</p>}
        <Modal
          open={importPreview !== null}
          title={t('memoryImportModalTitle')}
          closeLabel={t('close')}
          description={importPreview === null ? '' : t('memoryImportModalDesc', { file: importPreview.filename })}
          className={css.confirmModal ?? ''}
          onClose={() => { if (!busy) setImportPreview(null) }}
          footer={<>
            <Button data-modal-autofocus disabled={busy} onClick={() => { setImportPreview(null) }}>
              {t('cancelSettings')}
            </Button>
            <Button
              variant="primary"
              disabled={!ready || importPreview === null || importPreview.unique.length === 0}
              onClick={confirmImportMemories}
            >
              {t('memoryImportConfirmAction', { count: importPreview?.unique.length ?? 0 })}
            </Button>
          </>}
        >
          {importPreview !== null && (() => {
            const sensitiveCount = importPreview.unique.filter(item => needsSensitiveConfirmation(item.body)).length
            const previewItems = importPreview.unique.slice(0, MEMORY_IMPORT_PREVIEW_CAP)
            const hiddenCount = importPreview.unique.length - previewItems.length
            return (
              <div className={css.importPreviewBody}>
                <p className={css.importSummaryLine}>
                  {t('memoryImportSummaryCounts', {
                    count: importPreview.unique.length,
                    duplicates: importPreview.duplicateCount,
                  })}
                </p>
                {importPreview.skippedInvalidCount > 0 && (
                  <p className={css.importHintLine}>
                    {t('memoryImportSkippedInvalid', { count: importPreview.skippedInvalidCount })}
                  </p>
                )}
                {sensitiveCount > 0 && (
                  <p className={css.alert} role="note">
                    {t('memoryImportSensitiveNotice', { count: sensitiveCount })}
                  </p>
                )}
                {importPreview.unique.length === 0 ? (
                  <p className={css.muted}>{t('memoryImportNothingNew')}</p>
                ) : (
                  <>
                    <ul className={`${css.list} ${css.importPreviewList}`} aria-label={t('memoryImportPreviewListLabel')}>
                      {previewItems.map((item, idx) => (
                        <li key={`${String(idx)}-${item.category}-${item.scopeKind}`} className={css.importPreviewItem}>
                          <div className={css.importPreviewMeta}>
                            <Tag>{t(item.category)}</Tag>
                            <Tag>{t(item.scopeKind)}</Tag>
                            {needsSensitiveConfirmation(item.body) && (
                              <Tag tone="warning">{t('memoryImportSensitiveTag')}</Tag>
                            )}
                          </div>
                          <p className={css.importPreviewText}>{item.body}</p>
                        </li>
                      ))}
                    </ul>
                    {hiddenCount > 0 && (
                      <p className={css.importHintLine}>{t('memoryImportMoreItems', { count: hiddenCount })}</p>
                    )}
                  </>
                )}
              </div>
            )
          })()}
        </Modal>
        {recordStudyReview !== undefined && (
          <StudyReviewModal
            open={studyReviewOpen}
            t={t}
            items={dueStudyReviews}
            onRate={async (id, rating, signal) => {
              const res = await recordStudyReview(id, rating, signal)
              if (!signal.aborted && mountedRef.current) {
                setRevision(value => value + 1)
              }
              return res
            }}
            onCompleted={() => {
              if (mountedRef.current) setRevision(value => value + 1)
            }}
            onClose={() => { setStudyReviewOpen(false) }}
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
        <span aria-hidden="true">›</span>
      </button>
    </div>
  ) : null
  const panel = panelBody === null ? null : page
    ? <section ref={panelRef} data-avenlo-companion-page="" className={[css.panel, css.page].join(' ')} aria-label={heading}>{panelBody}</section>
    : (
      <LiquidGlassSurface
        panelRef={panelRef}
        position="fixed"
        className={css.panel}
        role="dialog"
        aria-label={heading}
        tabIndex={-1}
        style={externalPosition ?? position ?? hidden}
        footer={popoverFooter}
      >
        {panelBody}
      </LiquidGlassSurface>
    )
  if (page) return panel
  const headerBadgeCount = hasCapsuleStatusReader
    ? liveCapsuleBadge
    : (data?.pendingTotal ?? 0)
  return <div ref={rootRef} className={css.root}>
    {escalationStrip}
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
        onToggle={() => { setExternalPosition(null); setMemoryOnlyPopover(false); setRequestedOpen(value => !value) }}
      />
    </span>
    {panel === null ? null : createPortal(panel, document.body)}
  </div>
}
