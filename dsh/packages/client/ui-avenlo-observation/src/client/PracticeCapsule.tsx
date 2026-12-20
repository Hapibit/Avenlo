/** Session-header practice status backed by the owner's live boundary stream. */
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { PracticeUiStatus, SlotInspectionSummary } from '@deepseek-ai/dsh-avenlo-practice/types'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { isImeComposing, useAbortableResource, useAnchoredPosition, useDismissOnOutsidePointer } from '@deepseek-ai/dsh-client-ui-primitives'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { NS } from './locales.ts'
import { isWindowsPracticeClient, previewPracticePathProtection } from './practice-path-preview.ts'
import css from './PracticeCapsule.module.css'

/** Root-bound owner actions supplied by the existing header utility registration. */
export interface PracticeCapsuleInjected {
  watch(this: void, sessionId: string, signal: AbortSignal): AsyncIterable<PracticeUiStatus> & { dispose?(): void }
  protect(
    this: void, sessionId: string, protectedGlobs: string[], allowGlobs: string[] | undefined, signal: AbortSignal,
  ): Promise<PracticeUiStatus>
  hooks: { directoryFlow: HostObservable<boolean> }
  clear(this: void, sessionId: string, updatedAt: string, signal: AbortSignal): Promise<PracticeUiStatus>
  clearDirect?(this: void, sessionId: string, updatedAt: string, signal: AbortSignal): Promise<PracticeUiStatus>
  grantAllowPath?(
    this: void, sessionId: string, pathOrGlob: string, updatedAt: string, signal: AbortSignal,
  ): Promise<PracticeUiStatus>
  inspectSlots?(this: void, sessionId: string, filePath: string, signal: AbortSignal): Promise<SlotInspectionSummary>
  listProtectedSlots?(this: void, sessionId: string, signal: AbortSignal): Promise<SlotInspectionSummary[]>
  revokeTurnLease?(this: void, sessionId: string, signal: AbortSignal): Promise<PracticeUiStatus>
  subscribeReset(this: void, listener: () => void): () => void
}

/** Existing header root Session identity, locale and owner actions. */
export type PracticeCapsuleProps = Pick<PropsRuntime<'conversation.session.header.utilities'>, 'sessionId'>
  & PropsLocale<typeof NS> & InjectFace<PracticeCapsuleInjected>
  & PropsRenderSlots<'conversation.session.header.directoryFlow'>

interface VisibleStatus {
  sessionId: string
  state: PracticeUiStatus
  connected: boolean
}
interface SessionBinding { controller: AbortController; refresh(markOffline?: boolean): void }

const RETRY_DELAYS = [250, 1000, 4000, 15_000] as const

/** Accept newline-, comma-, or semicolon-separated workspace-relative globs. */
function parseGlobs(value: string): string[] {
  return value.split(/[\n,，;；]+/u).map(item => item.trim()).filter(item => item.length > 0)
}

function isConcreteRelativeFileRule(rule: string): boolean {
  const trimmed = rule.trim()
  if (trimmed.length === 0) return false
  if (/[*?{}]/u.test(trimmed)) return false
  if (trimmed.endsWith('/') || trimmed.endsWith('\\')) return false
  return true
}

function formatLeaseRemaining(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

function ShieldGlyph({ active, size = 16 }: { readonly active: boolean; readonly size?: number }): React.JSX.Element {
  return (
    <svg className={css.shieldIcon} width={size} height={size} viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path
        d="M10 2.6L4.25 4.95V9.55C4.25 13.3 6.72 16.32 10 17.4C13.28 16.32 15.75 13.3 15.75 9.55V4.95L10 2.6Z"
        stroke="currentColor"
        strokeWidth="1.55"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {active && (
        <path
          d="M7.5 10.1L9.2 11.8L12.75 8.25"
          stroke="currentColor"
          strokeWidth="1.55"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
    </svg>
  )
}

function PracticeCloseGlyph(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path d="M5.5 5.5L14.5 14.5M14.5 5.5L5.5 14.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  )
}

function PracticeChevronGlyph(): React.JSX.Element {
  return (
    <svg className={css.advancedChevron} width="12" height="12" viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path d="M7.5 5.25L12.5 10L7.5 14.75" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/**
 * Display protected path rules with an explicit request for owner confirmation.
 * While free, the same capsule is the owner's direct entry for starting protection.
 * @param props - Current Session and its authenticated practice actions.
 * @returns The capsule while protection status is known for this Session.
 */
export function PracticeCapsule({
  sessionId,
  t,
  watch,
  protect,
  clear,
  clearDirect,
  grantAllowPath,
  inspectSlots,
  listProtectedSlots,
  revokeTurnLease,
  subscribeReset,
  useDirectoryFlow,
  renderSlot,
}: PracticeCapsuleProps): React.JSX.Element | null {
  const panelId = useId()
  const allowFieldId = useId()
  const protectedFieldId = useId()
  const allowGlobsFieldId = useId()
  const previewFieldId = useId()
  const previewResultId = useId()
  const detailsRef = useRef<HTMLDetailsElement>(null)
  const summaryRef = useRef<HTMLElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [status, setStatus] = useState<VisibleStatus | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const [pendingOp, setPendingOp] = useState<'release' | 'allow' | 'enable' | 'revokeLease' | null>(null)
  const [protectedPaths, setProtectedPaths] = useState('')
  const [directoryFromPicker, setDirectoryFromPicker] = useState(false)
  const [picking, setPicking] = useState(false)
  const [allowPaths, setAllowPaths] = useState('')
  const [previewPath, setPreviewPath] = useState('')
  const [inlineAllowPath, setInlineAllowPath] = useState('')
  const [allowFailure, setAllowFailure] = useState<string | null>(null)
  const [enableFailure, setEnableFailure] = useState<string | null>(null)
  const [confirmingRelease, setConfirmingRelease] = useState(false)
  const [leaseFailure, setLeaseFailure] = useState<string | null>(null)
  const [nowMs, setNowMs] = useState(() => Date.now())
  const releaseConfirmTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const activeOpRef = useRef<AbortController | null>(null)
  const resetSlotsDataRef = useRef<(() => void) | null>(null)
  const binding = useRef<SessionBinding | null>(null)
  const directoryFlow = useDirectoryFlow(value => value)

  const clearReleaseConfirm = useCallback((): void => {
    if (releaseConfirmTimer.current !== null) {
      clearTimeout(releaseConfirmTimer.current)
      releaseConfirmTimer.current = null
    }
    setConfirmingRelease(false)
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    let currentWatch: AbortController | undefined
    let lastUpdatedAt: string | null = null
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    const offline = (): void => {
      setStatus(value => value?.sessionId === sessionId ? { ...value, connected: false } : value)
    }
    const startWatch = (markOffline = true, attemptIndex = 0): void => {
      if (controller.signal.aborted) return
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer)
        retryTimer = undefined
      }
      currentWatch?.abort()
      if (markOffline) offline()
      const attempt = new AbortController()
      currentWatch = attempt
      const signal = AbortSignal.any([controller.signal, attempt.signal])
      const startedAt = performance.now()
      void (async () => {
        let stream: ReturnType<typeof watch> | undefined
        try {
          stream = watch(sessionId, signal)
          for await (const state of stream) {
            if (signal.aborted) return
            setStatus({ sessionId, state, connected: true })
            if (!state.active || state.updatedAt !== lastUpdatedAt) {
              setFailure(null)
              setAllowFailure(null)
              clearReleaseConfirm()
            }
            lastUpdatedAt = state.updatedAt
          }
        } catch {
          if (!signal.aborted) offline()
        } finally {
          stream?.dispose?.()
        }
        if (signal.aborted) return
        offline()
        const next = performance.now() - startedAt >= 15_000 ? 0 : attemptIndex
        const delay = RETRY_DELAYS[Math.min(next, RETRY_DELAYS.length - 1)]
        if (delay !== undefined) {
          clearTimeout(retryTimer)
          retryTimer = setTimeout(() => {
            retryTimer = undefined
            startWatch(false, next + 1)
          }, delay)
        }
      })()
    }
    const refresh = (markOffline = true): void => { startWatch(markOffline, 0) }
    const active: SessionBinding = { controller, refresh }
    binding.current = active
    setFailure(null)
    setPendingOp(null)
    setAllowFailure(null)
    setInlineAllowPath('')
    setEnableFailure(null)
    setProtectedPaths('')
    setDirectoryFromPicker(false)
    setPicking(false)
    setAllowPaths('')
    setPreviewPath('')
    setLeaseFailure(null)
    resetSlotsDataRef.current?.()
    clearReleaseConfirm()
    const offReset = subscribeReset(() => { refresh(true) })
    refresh(true)
    return () => {
      controller.abort()
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer)
        retryTimer = undefined
      }
      clearReleaseConfirm()
      activeOpRef.current?.abort()
      activeOpRef.current = null
      offReset()
      if (binding.current === active) binding.current = null
    }
  }, [clearReleaseConfirm, sessionId, watch, subscribeReset])

  const closeCapsule = useCallback((): void => {
    clearReleaseConfirm()
    if (detailsRef.current !== null) detailsRef.current.open = false
    setOpen(false)
  }, [clearReleaseConfirm])

  const handleOpenChange = useCallback((nextOpen: boolean): void => {
    if (!nextOpen) closeCapsule()
    else setOpen(true)
  }, [closeCapsule])

  useDismissOnOutsidePointer(detailsRef, open && !picking, handleOpenChange, panelRef)

  const anchoredStyle = useAnchoredPosition({
    open,
    anchorRef: summaryRef,
    panelRef,
    side: 'bottom',
    align: 'end',
    gap: 6,
    margin: 12,
  })

  useEffect(() => {
    if (!directoryFlow) setPicking(false)
  }, [directoryFlow])

  useEffect(() => {
    setOpen(false)
  }, [sessionId])

  const activeLeaseExpiresAt = status?.sessionId === sessionId && status.state.active && status.state.turnLease?.active === true
    ? status.state.turnLease.expiresAt
    : null

  useEffect(() => {
    if (activeLeaseExpiresAt === null) {
      setLeaseFailure(null)
      return
    }
    const tick = (): void => {
      setNowMs(Date.now())
    }
    tick()
    if (activeLeaseExpiresAt <= Date.now()) return
    const timer = setInterval(tick, 1000)
    return () => {
      clearInterval(timer)
    }
  }, [activeLeaseExpiresAt])

  const hasSlotScanner = listProtectedSlots !== undefined || inspectSlots !== undefined
  const activeStatusForSlots = status?.sessionId === sessionId && status.state.active ? status.state : null
  const activeGlobsKey = activeStatusForSlots === null ? '' : activeStatusForSlots.protectedGlobs.join('\n')
  const activeUpdatedAtKey = activeStatusForSlots?.updatedAt ?? ''

  const slotsResource = useAbortableResource<readonly SlotInspectionSummary[]>(
    async (signal) => {
      if (activeStatusForSlots === null) return []
      let collected: SlotInspectionSummary[]
      if (listProtectedSlots !== undefined) {
        collected = await listProtectedSlots(sessionId, signal)
      } else if (inspectSlots !== undefined) {
        const concreteFiles = activeStatusForSlots.protectedGlobs
          .filter(isConcreteRelativeFileRule)
          .slice(0, 20)
        const settled = await Promise.allSettled(
          concreteFiles.map(filePath => inspectSlots(sessionId, filePath, signal)),
        )
        collected = []
        for (const item of settled) {
          if (item.status === 'fulfilled' && (item.value.humanSlotIds.length > 0 || item.value.malformed.length > 0)) {
            collected.push(item.value)
          }
        }
        collected.sort((a, b) => a.filePath.localeCompare(b.filePath))
      } else {
        collected = []
      }
      return collected.filter(item => item.humanSlotIds.length > 0 || item.malformed.length > 0)
    },
    [sessionId, hasSlotScanner, listProtectedSlots, inspectSlots, activeGlobsKey, activeUpdatedAtKey],
    {
      enabled: open && activeStatusForSlots !== null && hasSlotScanner,
      initialData: [],
    },
  )
  const {
    data: slotItems,
    loading: slotsLoading,
    refresh: refreshSlots,
    setData: setSlotItems,
    clearError: clearSlotsError,
  } = slotsResource
  const slotsFailed = slotsResource.error !== null
  resetSlotsDataRef.current = () => {
    setSlotItems([])
    clearSlotsError()
  }

  useEffect(() => {
    if (!open || picking) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || isImeComposing(event)) return
      event.preventDefault()
      event.stopPropagation()
      closeCapsule()
      summaryRef.current?.focus()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [closeCapsule, open, picking])

  if (status?.sessionId !== sessionId) return null
  const isActive = status.state.active
  const expected = status.state.updatedAt
  const leaseRemainingMs = activeLeaseExpiresAt === null ? 0 : Math.max(0, activeLeaseExpiresAt - nowMs)
  const turnLeaseActive = isActive && activeLeaseExpiresAt !== null && leaseRemainingMs > 0
  const leaseRemainingText = turnLeaseActive ? formatLeaseRemaining(leaseRemainingMs) : ''
  const totalPendingHumanSlots = slotItems.reduce((sum, item) => sum + item.humanSlotIds.length, 0)
  const requesting = pendingOp === 'release'
  const allowing = pendingOp === 'allow'
  const enabling = pendingOp === 'enable'
  const revokingLease = pendingOp === 'revokeLease'
  const busy = pendingOp !== null
  const runPracticeMutation = async (
    kind: 'release' | 'allow' | 'enable' | 'revokeLease',
    clearError: () => void,
    run: (signal: AbortSignal) => Promise<PracticeUiStatus>,
    onSuccess: (nextState: PracticeUiStatus) => void,
    onError: (error: unknown, current: SessionBinding) => void,
  ): Promise<void> => {
    const current = binding.current
    if (current === null || activeOpRef.current !== null || !status.connected) return
    const operation = new AbortController()
    activeOpRef.current = operation
    const signal = AbortSignal.any([operation.signal, current.controller.signal])
    setPendingOp(kind)
    clearError()
    try {
      const nextState = await run(signal)
      if (signal.aborted) return
      setStatus({ sessionId, state: nextState, connected: true })
      onSuccess(nextState)
      current.refresh(false)
    } catch (error) {
      if (!signal.aborted) onError(error, current)
    } finally {
      if (activeOpRef.current === operation) activeOpRef.current = null
      if (!signal.aborted) setPendingOp(null)
    }
  }
  const handleRevokeTurnLease = (): Promise<void> => {
    if (revokeTurnLease === undefined) return Promise.resolve()
    return runPracticeMutation(
      'revokeLease',
      () => { setLeaseFailure(null) },
      signal => revokeTurnLease(sessionId, signal),
      () => {},
      (_error, current) => {
        setLeaseFailure(t('practiceTurnLeaseRevokeFailed'))
        current.refresh(false)
      },
    )
  }
  const requestRelease = (): Promise<void> => {
    if (expected === null) return Promise.resolve()
    const releaseFn = clearDirect ?? clear
    return runPracticeMutation(
      'release',
      () => { setFailure(null) },
      signal => releaseFn(sessionId, expected, signal),
      () => {},
      (_error, current) => {
        setFailure(sessionId)
        current.refresh(false)
      },
    )
  }
  const grantInlineAllow = (): Promise<void> => {
    const pathOrGlob = inlineAllowPath.trim()
    if (grantAllowPath === undefined || expected === null || pathOrGlob.length === 0) return Promise.resolve()
    return runPracticeMutation(
      'allow',
      () => { setAllowFailure(null) },
      signal => grantAllowPath(sessionId, pathOrGlob, expected, signal),
      () => { setInlineAllowPath('') },
      (error, current) => {
        setAllowFailure(error instanceof Error && error.message.trim().length > 0
          ? error.message
          : t('practiceAllowPathFailed'))
        current.refresh(false)
      },
    )
  }
  const startProtectionWith = (protectedGlobs: string[], allowGlobsList: string[] = []): Promise<void> => {
    const current = binding.current
    if (current === null || activeOpRef.current !== null || !status.connected) return Promise.resolve()
    if (protectedGlobs.length === 0) {
      setEnableFailure(t('practiceEnableNeedsPaths'))
      return Promise.resolve()
    }
    return runPracticeMutation(
      'enable',
      () => { setEnableFailure(null) },
      signal => protect(sessionId, protectedGlobs, allowGlobsList, signal),
      () => {
        setProtectedPaths('')
        setDirectoryFromPicker(false)
        setAllowPaths('')
        closeCapsule()
      },
      (error) => {
        setEnableFailure(error instanceof Error && error.message.trim().length > 0
          ? error.message
          : t('practiceEnableFailed'))
      },
    )
  }
  const startProtection = async (): Promise<void> => {
    const protectedGlobs = directoryFromPicker ? [protectedPaths] : parseGlobs(protectedPaths)
    await startProtectionWith(protectedGlobs, parseGlobs(allowPaths))
  }

  const triggerLabel = t(isActive ? 'practiceActive' : 'practiceEnable')
  const previewProtectedGlobs = isActive
    ? status.state.protectedGlobs
    : (directoryFromPicker ? [protectedPaths] : parseGlobs(protectedPaths))
  const previewAllowGlobs = isActive
    ? (status.state.allowGlobs ?? [])
    : parseGlobs(allowPaths)
  const pathPreview = previewPracticePathProtection(
    previewPath,
    previewProtectedGlobs,
    previewAllowGlobs,
    { caseInsensitive: isWindowsPracticeClient() },
  )
  const pathPreviewBox = (
    <div className={css.previewBox} data-practice-path-preview="">
      <label htmlFor={previewFieldId} className={css.field}>
        <span>{t('practicePathPreviewLabel')}</span>
        <input
          id={previewFieldId}
          className={css.input}
          value={previewPath}
          placeholder={t('practicePathPreviewPlaceholder')}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck={false}
          aria-describedby={pathPreview.verdict === 'empty' ? undefined : previewResultId}
          onChange={(event) => { setPreviewPath(event.currentTarget.value) }}
        />
      </label>
      {pathPreview.verdict === 'empty' ? (
        <p className={css.hint}>{t('practicePathPreviewHint')}</p>
      ) : (
        <p
          id={previewResultId}
          aria-live="polite"
          className={css.previewVerdict}
          data-verdict={pathPreview.verdict}
        >
          <span className={css.previewVerdictDot} aria-hidden="true" />
          <span>
            {pathPreview.verdict === 'protected'
              ? t('practicePathPreviewProtected', { rule: pathPreview.matchedRule ?? '' })
              : pathPreview.verdict === 'allowed-override'
                ? t('practicePathPreviewAllowedOverride', { rule: pathPreview.matchedRule ?? '' })
                : t('practicePathPreviewUnprotected')}
          </span>
        </p>
      )}
    </div>
  )
  const panel = (
    <div
      ref={panelRef}
      id={panelId}
      className={css.panel}
      role="dialog"
      aria-label={triggerLabel}
      style={anchoredStyle ?? { visibility: 'hidden', left: 0, top: 0 }}
    >
      <div className={css.panelHeader}>
        <span className={css.panelHeaderTitle}>
          <ShieldGlyph active={isActive} size={15} />
          <strong className={css.panelTitle}>{t('practicePopoverTitle')}</strong>
        </span>
        <span className={css.statusBadge} data-active={isActive ? 'true' : undefined}>
          {t(isActive ? 'practiceStatusActive' : 'practiceStatusIdle')}
        </span>
      </div>
      <p className={css.intro}>{t('practicePopoverDesc')}</p>
      {isActive ? (
        <>
          {turnLeaseActive && (
            <div className={css.leaseBanner} data-avenlo-practice-lease="">
              <div className={css.leaseHeader}>
                <span className={css.leaseTitleGroup}>
                  <span className={css.leaseDot} aria-hidden="true" />
                  <strong className={css.leaseTitle}>{t('practiceTurnLeaseTitle')}</strong>
                </span>
                <span className={css.leaseCountdown} data-avenlo-practice-lease-countdown="">
                  {t('practiceTurnLeaseCountdown', { remaining: leaseRemainingText })}
                </span>
              </div>
              <p className={css.leaseDesc}>{t('practiceTurnLeaseDesc')}</p>
              {leaseFailure !== null && <p role="alert" className={css.error}>{leaseFailure}</p>}
              {revokeTurnLease !== undefined && (
                <div className={css.leaseActions}>
                  <button
                    type="button"
                    className={css.leaseRevokeBtn}
                    data-avenlo-practice-revoke-lease=""
                    disabled={!status.connected || busy}
                    onClick={() => { void handleRevokeTurnLease() }}
                  >
                    {revokingLease ? t('practiceTurnLeaseRevoking') : t('practiceTurnLeaseRevoke')}
                  </button>
                </div>
              )}
            </div>
          )}
          <div className={css.ruleGroup}>
            <strong className={css.sectionLabel}>{t('practicePaths')}</strong>
            <ul className={css.paths}>
              {status.state.protectedGlobs.map(path => <li key={path} className={css.pathChip}><code>{path}</code></li>)}
            </ul>
            {(status.state.truncatedProtectedCount ?? 0) > 0 && (
              <p className={css.hint}>
                {t('practiceTruncatedHint', { count: String(status.state.truncatedProtectedCount) })}
              </p>
            )}
          </div>
          {(status.state.allowGlobs?.length ?? 0) > 0 && (
            <div className={css.ruleGroup}>
              <strong className={css.sectionLabel}>{t('practiceAllowGlobsTitle')}</strong>
              <ul className={css.paths}>
                {status.state.allowGlobs?.map(path => <li key={path} className={css.pathChip}><code>{path}</code></li>)}
              </ul>
            </div>
          )}
          {!status.connected && <p role="status" className={css.hint}>{t('practiceStatusUnavailable')}</p>}
          {failure === sessionId && <p role="alert" className={css.error}>{t('practiceReleaseUnconfirmed')}</p>}
          <button
            type="button"
            className={confirmingRelease ? `${css.release} ${css.releaseConfirm}` : css.release}
            disabled={!status.connected || busy || expected === null}
            title={confirmingRelease ? t('practiceReleaseConfirmHint') : undefined}
            data-confirming={confirmingRelease ? 'true' : undefined}
            onClick={() => {
              if (!confirmingRelease) {
                if (releaseConfirmTimer.current !== null) clearTimeout(releaseConfirmTimer.current)
                setConfirmingRelease(true)
                releaseConfirmTimer.current = setTimeout(() => {
                  releaseConfirmTimer.current = null
                  setConfirmingRelease(false)
                }, 4000)
                return
              }
              clearReleaseConfirm()
              void requestRelease()
            }}
          >
            {requesting
              ? t('practiceConfirming')
              : confirmingRelease
                ? t('practiceReleaseConfirm')
                : t('practiceRelease')}
          </button>
          {hasSlotScanner && (
            <div className={css.slotsBox} data-avenlo-practice-slots="">
              <div className={css.slotsHeader}>
                <span className={css.slotsTitleGroup}>
                  <strong className={css.sectionLabel}>{t('practicePendingSlotsTitle')}</strong>
                  {totalPendingHumanSlots > 0 && (
                    <span className={css.slotsCountBadge} data-avenlo-practice-slots-count={String(totalPendingHumanSlots)}>
                      {t('practicePendingSlotsCount', { count: String(totalPendingHumanSlots) })}
                    </span>
                  )}
                </span>
                <button
                  type="button"
                  className={css.slotsRefreshBtn}
                  data-avenlo-practice-slots-refresh=""
                  disabled={slotsLoading || !status.connected}
                  onClick={() => { refreshSlots() }}
                >
                  {t('practicePendingSlotsRefresh')}
                </button>
              </div>
              {slotsLoading && slotItems.length === 0 ? (
                <p className={css.hint}>{t('practicePendingSlotsLoading')}</p>
              ) : slotsFailed ? (
                <p role="alert" className={css.error}>{t('practicePendingSlotsFailed')}</p>
              ) : slotItems.length === 0 ? (
                <p className={css.hint}>{t('practicePendingSlotsEmpty')}</p>
              ) : (
                <ul className={css.slotList}>
                  {slotItems.map(item => (
                    <li key={item.filePath} className={css.slotRow} data-avenlo-practice-slot-file={item.filePath}>
                      <code className={css.slotFilePath}>{item.filePath}</code>
                      <span className={css.slotRowMeta}>
                        {item.humanSlotIds.length > 0 && (
                          <span className={css.slotFileBadge}>
                            {t('practiceSlotFileCount', { count: String(item.humanSlotIds.length) })}
                          </span>
                        )}
                        {item.malformed.length > 0 && (
                          <span className={css.slotMalformedBadge}>
                            {t('practiceSlotMalformedBadge')}
                          </span>
                        )}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          {grantAllowPath !== undefined && (
            <div className={css.allowInline}>
              <label htmlFor={allowFieldId} className={css.field}>
                <span>{t('practiceAllowLabel')}</span>
                <input
                  id={allowFieldId}
                  className={css.input}
                  value={inlineAllowPath}
                  placeholder={t('practiceAllowPathPlaceholder')}
                  disabled={!status.connected || busy || expected === null}
                  onChange={(event) => { setInlineAllowPath(event.currentTarget.value) }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !isImeComposing(event)) {
                      event.preventDefault()
                      void grantInlineAllow()
                    }
                  }}
                />
              </label>
              {allowFailure !== null && <p role="alert" className={css.error}>{allowFailure}</p>}
              <button
                type="button"
                className={css.release}
                disabled={!status.connected || busy || expected === null || inlineAllowPath.trim().length === 0}
                onClick={() => { void grantInlineAllow() }}
              >
                {allowing ? t('practiceAllowingPath') : t('practiceAllowPathButton')}
              </button>
            </div>
          )}
          {pathPreviewBox}
        </>
      ) : (
        <>
          <p className={css.quickHeading}>{t('practiceQuickHint')}</p>
          <div className={css.quickList}>
            <button
              type="button"
              className={css.presetCard}
              disabled={picking || busy || !status.connected}
              onClick={() => { void startProtectionWith(['**']) }}
            >
              <span className={css.presetTitle}>{t('practiceQuickWholeProject')}</span>
              <span className={css.presetSub}>{t('practiceQuickWholeDesc')}</span>
            </button>
            <button
              type="button"
              className={css.presetCard}
              disabled={picking || busy || !status.connected}
              onClick={() => { void startProtectionWith(['src/**']) }}
            >
              <span className={css.presetTitle}>{t('practiceQuickSrc')}</span>
              <span className={css.presetSub}>{t('practiceQuickSrcDesc')}</span>
            </button>
            {directoryFlow && (
              <button
                type="button"
                className={css.release}
                disabled={picking || busy || !status.connected}
                onClick={() => { setPicking(true) }}
              >
                {t('practiceChooseDirectory')}
              </button>
            )}
          </div>
          {directoryFlow && picking && renderSlot('conversation.session.header.directoryFlow', {
            open: true,
            busy: false,
            onPicked: (path) => {
              setProtectedPaths(path)
              setDirectoryFromPicker(true)
              setEnableFailure(null)
              setPicking(false)
              void startProtectionWith([path])
            },
            onCancel: () => { setPicking(false) },
            onError: () => {
              setEnableFailure(t('practiceChooseDirectoryFailed'))
              setPicking(false)
            },
          })}
          <details className={css.advanced}>
            <summary className={css.advancedToggle}>
              <PracticeChevronGlyph />
              <span>{t('practiceCustomSummary')}</span>
            </summary>
            <p className={css.hint}>{t('practiceEnableHint')}</p>
            <label htmlFor={protectedFieldId} className={css.field}>
              <span>{t('practicePaths')}</span>
              <textarea
                id={protectedFieldId}
                className={css.textarea}
                value={protectedPaths}
                placeholder={t('practicePathsPlaceholder')}
                rows={3}
                disabled={busy || !status.connected}
                onChange={(event) => { setProtectedPaths(event.currentTarget.value); setDirectoryFromPicker(false) }}
              />
            </label>
            <label htmlFor={allowGlobsFieldId} className={css.field}>
              <span>{t('practiceAllowLabel')}</span>
              <input
                id={allowGlobsFieldId}
                className={css.input}
                value={allowPaths}
                placeholder={t('practiceAllowPlaceholder')}
                disabled={busy || !status.connected}
                onChange={(event) => { setAllowPaths(event.currentTarget.value) }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !isImeComposing(event)) {
                    event.preventDefault()
                    void startProtection()
                  }
                }}
              />
            </label>
            {pathPreviewBox}
            <div className={css.actions}>
              <button type="button" className={css.primary} disabled={picking || busy || !status.connected}
                onClick={() => { void startProtection() }}>
                {enabling ? t('practiceStartingProtection') : t('practiceStartProtection')}
              </button>
              <button type="button" className={css.release} disabled={busy}
                onClick={() => {
                  setPicking(false)
                  setProtectedPaths('')
                  setDirectoryFromPicker(false)
                  setAllowPaths('')
                  setPreviewPath('')
                  setEnableFailure(null)
                  closeCapsule()
                }}>
                {t('practiceCancel')}
              </button>
            </div>
          </details>
          {enableFailure !== null && <p role="alert" className={css.error}>{enableFailure}</p>}
          {!status.connected && <p role="status" className={css.hint}>{t('practiceStatusUnavailable')}</p>}
        </>
      )}
      <button
        type="button"
        className={css.closeBtn}
        aria-label={t('practiceClose')}
        title={t('practiceClose')}
        onClick={() => {
          closeCapsule()
          summaryRef.current?.focus()
        }}
      >
        <PracticeCloseGlyph />
      </button>
    </div>
  )

  return (
    <details
      ref={detailsRef}
      key={sessionId}
      className={css.capsule}
      data-avenlo-practice-capsule=""
      onToggle={(event) => {
        setOpen(event.currentTarget.open)
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !isImeComposing(event) && detailsRef.current?.open === true && !picking) {
          event.preventDefault()
          event.stopPropagation()
          closeCapsule()
          summaryRef.current?.focus()
        }
      }}
    >
      <summary
        ref={summaryRef}
        className={css.trigger}
        data-active={isActive ? 'true' : undefined}
        data-open={open ? 'true' : undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        title={t(isActive ? 'practiceTriggerTitleActive' : 'practiceTriggerTitleIdle')}
        aria-label={triggerLabel}
      >
        <ShieldGlyph active={isActive} size={16} />
        {isActive && <span className={css.statusDot} aria-hidden="true" />}
        <span className={css.triggerText}>{triggerLabel}</span>
        {turnLeaseActive && (
          <span className={css.triggerLeaseChip} data-avenlo-practice-lease-badge="">
            {t('practiceTurnLeaseChip', { remaining: leaseRemainingText })}
          </span>
        )}
      </summary>
      {open && typeof document !== 'undefined' && createPortal(panel, document.body)}
    </details>
  )
}
