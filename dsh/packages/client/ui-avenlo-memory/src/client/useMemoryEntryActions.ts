/** Async mutation runner, health/hygiene audit, study review, escalation, and record-draft action hook for `MemoryEntry`. */
import type React from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { useAbortableResource } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type {
  ConflictArbitrationAction,
  MemoryDraft,
  MemoryHealthReport,
  MemoryId,
  MemoryLedgerReport,
  MemoryRecord,
} from '@deepseek-ai/dsh-avenlo-memory/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { CompanionCapsuleRuntime } from './CompanionCapsule.tsx'
import type { BookTab } from './CompanionNavigation.tsx'
import type { MemoryKey, NS } from './locales.ts'
import type {
  CompanionAttentionEscalation,
  EntryActionResult,
  MemoryDueStudyReviewItem,
  MemoryEditDraft,
  MemoryEntryInjected,
  MemoryPageView,
  MemoryPendingSuggestionsSummary,
} from './types.ts'
import { formatFriendlyMemoryError } from './ui-helpers.ts'
import { launchMemoryGraphProjection } from './v4-actions.ts'

const EMPTY_DUE_STUDY_REVIEWS: readonly MemoryDueStudyReviewItem[] = []
const EMPTY_PENDING_SUGGESTIONS: MemoryPendingSuggestionsSummary = { count: 0, previews: [] }
const EMPTY_ESCALATIONS: readonly CompanionAttentionEscalation[] = []

export interface MemoryActionFailure {
  readonly title: MemoryKey
  readonly detail: string
}

export type MemoryPerformFn = (
  operation: (signal: AbortSignal) => Promise<EntryActionResult>,
  success: MemoryKey,
  question?: boolean,
  failure?: MemoryKey,
) => Promise<EntryActionResult | undefined>

export interface UseMemoryEntryActionsOptions {
  readonly t: TranslateNS<typeof NS>
  readonly tRef: React.RefObject<TranslateNS<typeof NS>>
  readonly owner: boolean
  readonly open: boolean
  readonly tab: BookTab
  readonly reviewSessionId: SessionId | undefined
  readonly revision: number
  readonly setRevision: React.Dispatch<React.SetStateAction<number>>
  readonly data: MemoryPageView | undefined
  readonly exportableRecords: readonly MemoryRecord[]
  readonly confirmContextKey: string
  readonly mountedRef: React.RefObject<boolean>
  readonly onStartAction: () => void
  readonly setQuestionHidden: React.Dispatch<React.SetStateAction<boolean>>
  readonly setPendingUpdatesExpanded: React.Dispatch<React.SetStateAction<boolean | undefined>>
  readonly review: MemoryEntryInjected['review']
  readonly forget: MemoryEntryInjected['forget']
  readonly undo: MemoryEntryInjected['undo']
  readonly reverifyRecord: MemoryEntryInjected['reverifyRecord']
  readonly listDueStudyReviews: MemoryEntryInjected['listDueStudyReviews']
  readonly recordStudyReview: MemoryEntryInjected['recordStudyReview']
  readonly listPendingSuggestions: MemoryEntryInjected['listPendingSuggestions']
  readonly settlePendingSuggestions: MemoryEntryInjected['settlePendingSuggestions']
  readonly dismissPendingSuggestions: MemoryEntryInjected['dismissPendingSuggestions']
  readonly rollbackCausalClosure: MemoryEntryInjected['rollbackCausalClosure']
  readonly inspectHealth: MemoryEntryInjected['inspectHealth']
  readonly runDreamHygiene: MemoryEntryInjected['runDreamHygiene']
  readonly setGrowthEnabled: MemoryEntryInjected['setGrowthEnabled']
  readonly removeRecent: MemoryEntryInjected['removeRecent']
  readonly unshareRecent: MemoryEntryInjected['unshareRecent']
  readonly requestReview: ((sessionId: SessionId, signal: AbortSignal) => Promise<{ text: string }>) | undefined
  readonly verifyLedger: ((signal: AbortSignal) => Promise<MemoryLedgerReport>) | undefined
  readonly capsuleRuntime: CompanionCapsuleRuntime | undefined
  readonly listEscalations: MemoryEntryInjected['listEscalations']
  readonly acknowledgeEscalation: MemoryEntryInjected['acknowledgeEscalation']
  readonly dismissRippleAlert: MemoryEntryInjected['dismissRippleAlert']
  readonly resolveConflictPair: MemoryEntryInjected['resolveConflictPair']
  readonly loadGraphRecords: MemoryEntryInjected['loadGraphRecords']
  readonly propsReject: ((ids: MemoryId[], signal: AbortSignal) => Promise<EntryActionResult>) | undefined
}

export function useMemoryEntryActions(options: UseMemoryEntryActionsOptions) {
  const {
    t, tRef, owner, open, tab, reviewSessionId, revision, setRevision, data, exportableRecords,
    confirmContextKey, mountedRef, onStartAction, setQuestionHidden, setPendingUpdatesExpanded,
    review, forget, undo, reverifyRecord, listDueStudyReviews, recordStudyReview,
    listPendingSuggestions, settlePendingSuggestions, dismissPendingSuggestions,
    rollbackCausalClosure, inspectHealth, runDreamHygiene, setGrowthEnabled,
    removeRecent, unshareRecent, requestReview, verifyLedger, capsuleRuntime,
    listEscalations, acknowledgeEscalation, dismissRippleAlert, resolveConflictPair,
    loadGraphRecords, propsReject,
  } = options

  const [busy, setBusy] = useState(false)
  const [actionFailed, setActionFailed] = useState<MemoryActionFailure | null>(null)
  const [feedback, setFeedback] = useState<MemoryKey | null>(null)
  const [reviewResult, setReviewResult] = useState<string | null>(null)
  const [ledgerReport, setLedgerReport] = useState<MemoryLedgerReport | null>(null)
  const [healthReport, setHealthReport] = useState<MemoryHealthReport | null>(null)
  const [healthLoading, setHealthLoading] = useState(false)
  const [healthStaging, setHealthStaging] = useState(false)
  const [healthStagedNotice, setHealthStagedNotice] = useState<string | null>(null)
  const [healthError, setHealthError] = useState<string | null>(null)
  const [healthRevision, setHealthRevision] = useState(0)
  const [studyReviewOpen, setStudyReviewOpen] = useState(false)
  const [suggestionsBusy, setSuggestionsBusy] = useState(false)
  const [confirmingObsolete, setConfirmingObsolete] = useState<{ id: MemoryId; key: string } | null>(null)
  const [drafts, setDrafts] = useState<ReadonlyMap<MemoryId, MemoryEditDraft>>(() => new Map())
  const [importanceDrafts, setImportanceDrafts] = useState<ReadonlyMap<MemoryId, { value: string }>>(() => new Map())
  const [escalationRevision, setEscalationRevision] = useState(0)
  const [ackingEscalations, setAckingEscalations] = useState<ReadonlySet<string>>(() => new Set())

  const action = useRef<AbortController | null>(null)
  const healthStageController = useRef<AbortController | null>(null)
  const graphFetchController = useRef<AbortController | null>(null)
  const escalationAckControllers = useRef<Set<AbortController>>(new Set())

  useEffect(() => () => {
    action.current?.abort()
    for (const controller of escalationAckControllers.current) controller.abort()
    escalationAckControllers.current.clear()
    healthStageController.current?.abort()
    healthStageController.current = null
    graphFetchController.current?.abort()
    graphFetchController.current = null
  }, [])

  useEffect(() => {
    if (feedback === null) return
    const timer = window.setTimeout(() => { setFeedback(null) }, 3500)
    return () => { window.clearTimeout(timer) }
  }, [feedback])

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
  }, [open, tab, inspectHealth, revision, healthRevision, reviewSessionId, tRef])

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

  const perform: MemoryPerformFn = async (operation, success, question = false, failure = 'reviewFailed') => {
    if (action.current !== null) return undefined
    const controller = new AbortController()
    action.current = controller
    setBusy(true)
    setActionFailed(null)
    setFeedback(null)
    onStartAction()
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
  const performStable = useCallback<MemoryPerformFn>(
    (operation, success, question, failure) => performRef.current(operation, success, question, failure),
    [],
  )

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
  }, [busy, healthStaging, runDreamHygiene, setPendingUpdatesExpanded, setRevision, tRef])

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
  }, [mountedRef, reviewSessionId, setPendingSuggestions, settlePendingSuggestions, suggestionsBusy])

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
  }, [dismissPendingSuggestions, mountedRef, reviewSessionId, setPendingSuggestions, suggestionsBusy])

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

  const handleAcknowledgeEscalation = useCallback((id: string) => {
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
  }, [acknowledgeEscalation, ackingEscalations, mountedRef, setEscalations, tRef])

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

  const handleCloseLedgerReport = useCallback(() => { setLedgerReport(null) }, [])
  const handleCloseReviewResult = useCallback(() => { setReviewResult(null) }, [])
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
  }, [data?.approved, data?.approvedTotal, exportableRecords, loadGraphRecords, mountedRef, tRef])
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
  const handleResolveConflict = useCallback((olderId: MemoryId, newerId: MemoryId, conflictAction: ConflictArbitrationAction) => {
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
  const handleGrowthEnabledChange = useCallback((enabled: boolean) => {
    if (setGrowthEnabled === undefined) return
    void performStable(signal => setGrowthEnabled(enabled, signal), enabled ? 'growthOn' : 'growthOff')
  }, [performStable, setGrowthEnabled])
  const handleStudyRate = useCallback(async (id: MemoryId, rating: 1 | 2 | 3 | 4, signal: AbortSignal) => {
    if (recordStudyReview === undefined) return {}
    const res = await recordStudyReview(id, rating, signal)
    if (!signal.aborted && mountedRef.current) {
      setRevision(value => value + 1)
    }
    return res
  }, [mountedRef, recordStudyReview, setRevision])
  const handleStudyCompleted = useCallback(() => {
    if (mountedRef.current) setRevision(value => value + 1)
  }, [mountedRef, setRevision])
  const handleStudyClose = useCallback(() => { setStudyReviewOpen(false) }, [])

  return {
    busy,
    actionFailed,
    setActionFailed,
    feedback,
    setFeedback,
    reviewResult,
    ledgerReport,
    healthReport,
    healthLoading,
    healthStaging,
    healthStagedNotice,
    healthError,
    studyReviewOpen,
    suggestionsBusy,
    confirmingObsoleteId: confirmingObsolete?.key === confirmContextKey ? confirmingObsolete.id : null,
    drafts,
    importanceDrafts,
    escalations,
    ackingEscalations,
    setEscalationRevision,
    dueStudyReviews,
    pendingSuggestions,
    performStable,
    handleStageHygiene,
    handleAdoptSuggestions,
    handleDismissSuggestions,
    handleAcknowledgeEscalation,
    edit,
    changeDraft,
    cancelDraft,
    onChangeRecordImportance,
    onClearRecordImportance,
    handleCloseLedgerReport,
    handleCloseReviewResult,
    handleLaunchMemoryGraph,
    handleDeactivateRippleTarget,
    handleDismissRippleAlert,
    handleResolveConflict,
    handleRefreshHealth,
    handleReverifyRecord,
    handleResolveConflictKeepNewer,
    handleOpenStudyReview,
    handleUnshareRecentClick,
    handleRemoveRecentClick,
    approveDraftItem,
    rejectDraftItem,
    handleRequestReviewClick,
    handleVerifyLedgerClick,
    handleReverifyHistoryClick,
    handleConfirmObsoleteClick,
    handleCancelObsoleteClick,
    handleRequestObsoleteClick,
    handleUndoEvolution,
    handleRollbackCausalClosure,
    handleGrowthEnabledChange,
    handleStudyRate,
    handleStudyCompleted,
    handleStudyClose,
  }
}

export type MemoryEntryActionsState = ReturnType<typeof useMemoryEntryActions>
