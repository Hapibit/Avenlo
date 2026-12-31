/**
 * Stateful data, live-invalidation, and pedagogy-mode hook for `StudyWorkbenchPage`.
 */
import type React from 'react'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { RemoteError, remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import {
  isClientStudyPedagogyMode,
  type StudyPedagogyMode,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type { StudyWorkbenchOverview } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { StudyWorkbenchPageProps } from '../contract/study-contract.ts'
import { isStudyWorkbenchOverviewShape, STUDY_MODE_KEYS } from './study-helpers.ts'

const STUDY_PENDING_TIMEOUT_MS = 10_000
const STUDY_OVERVIEW_LIMIT = 80

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** The required study or companion Remote capability is not currently mounted. */
    'avenlo-study/remote-unavailable': { readonly operation: string }
    /** The Host returned an unexpected study overview payload shape. */
    'avenlo-study/invalid-overview': Record<string, never>
  }
}

function noopSubscribe(): () => void {
  return () => {}
}

function isAbortErrorLike(error: unknown): boolean {
  return typeof error === 'object' && error !== null && Reflect.get(error, 'name') === 'AbortError'
}

function formatStudyErrorDetail(error: unknown, t: StudyWorkbenchPageProps['t']): string {
  if (isAbortErrorLike(error)) return t('errorAborted')
  const detail = error instanceof Error ? error.message.trim() : String(error).trim()
  return detail.length > 0 ? detail : t('errorFallback')
}

function isRemoteUnavailableError(error: unknown): boolean {
  const code: string | undefined = remoteErrorOf(error)?.code
  return code === 'avenlo-study/remote-unavailable' || code === 'remote/unavailable' || code === 'unavailable'
}

/** Input callbacks supplied from `StudyWorkbenchPageProps` into {@link useStudyOverview}. */
export interface UseStudyOverviewOptions {
  readonly tRef: React.RefObject<StudyWorkbenchPageProps['t']>
  readonly available: boolean
  readonly getAvailable?: (() => boolean) | undefined
  readonly subscribeAvailable?: ((listener: () => void) => () => void) | undefined
  readonly loadOverview: StudyWorkbenchPageProps['loadOverview']
  readonly getStudyMode: StudyWorkbenchPageProps['getStudyMode']
  readonly setStudyMode: StudyWorkbenchPageProps['setStudyMode']
  readonly subscribeChanges: StudyWorkbenchPageProps['subscribeChanges']
  readonly showToast: (message: string) => void
  readonly mountedRef: React.RefObject<boolean>
}

/** Reactive state and actions returned by {@link useStudyOverview}. */
export interface UseStudyOverviewResult {
  readonly available: boolean
  readonly overview: StudyWorkbenchOverview | null
  readonly studyMode: StudyPedagogyMode
  readonly savingMode: boolean
  readonly refreshing: boolean
  readonly pendingTimedOut: boolean
  readonly loadFailed: boolean
  readonly loadErrorDetail: string | null
  readonly triggerRefresh: () => void
  readonly handleSelectStudyMode: (nextMode: StudyPedagogyMode) => void
}

/**
 * Manage Study Workbench availability, live revision subscriptions, overview fetches,
 * timeout/error states, and optimistic coaching-mode persistence.
 * @param options - Bound RPC callbacks, availability store hooks, and toast notifier.
 * @returns Current study overview state and mutation callbacks.
 */
export function useStudyOverview({
  tRef,
  available: availableProp,
  getAvailable,
  subscribeAvailable,
  loadOverview,
  getStudyMode,
  setStudyMode,
  subscribeChanges,
  showToast,
  mountedRef,
}: UseStudyOverviewOptions): UseStudyOverviewResult {
  const readAvailable = useCallback(
    () => (getAvailable !== undefined ? getAvailable() : availableProp),
    [getAvailable, availableProp],
  )
  const available = useSyncExternalStore(
    subscribeAvailable ?? noopSubscribe,
    readAvailable,
    readAvailable,
  )

  const [overview, setOverview] = useState<StudyWorkbenchOverview | null>(null)
  const [studyMode, setStudyModeState] = useState<StudyPedagogyMode>('gentle-scaffold')
  const [savingMode, setSavingMode] = useState<boolean>(false)
  const [refreshing, setRefreshing] = useState<boolean>(false)
  const [pendingTimedOut, setPendingTimedOut] = useState<boolean>(false)
  const [loadFailed, setLoadFailed] = useState<boolean>(false)
  const [loadErrorDetail, setLoadErrorDetail] = useState<string | null>(null)
  const [reloadNonce, setReloadNonce] = useState<number>(0)

  const overviewRef = useRef<StudyWorkbenchOverview | null>(null)
  overviewRef.current = overview
  const modeCtrlRef = useRef<AbortController | null>(null)

  useEffect(() => () => {
    modeCtrlRef.current?.abort()
    modeCtrlRef.current = null
  }, [])

  const triggerRefresh = useCallback((): void => {
    setReloadNonce(n => n + 1)
  }, [])

  useEffect(() => {
    if (!available) return
    const ctrl = new AbortController()
    try {
      subscribeChanges(() => {
        if (!ctrl.signal.aborted) {
          setReloadNonce(n => n + 1)
        }
      }, ctrl.signal)
    } catch (error: unknown) {
      console.warn('[avenlo-study] failed to subscribe to live memory updates:', error)
    }
    return () => { ctrl.abort() }
  }, [available, subscribeChanges])

  useEffect(() => {
    if (!available) {
      setPendingTimedOut(false)
      setRefreshing(false)
      return
    }
    const ctrl = new AbortController()
    const isInitial = overviewRef.current === null
    setLoadFailed(false)
    setLoadErrorDetail(null)
    setPendingTimedOut(false)
    setRefreshing(!isInitial)

    const timeoutId = isInitial
      ? window.setTimeout(() => {
        if (!ctrl.signal.aborted) setPendingTimedOut(true)
      }, STUDY_PENDING_TIMEOUT_MS)
      : undefined

    const clearPendingTimer = (): void => {
      if (timeoutId !== undefined) window.clearTimeout(timeoutId)
    }

    const handleFailure = (error: unknown): void => {
      clearPendingTimer()
      if (ctrl.signal.aborted) return
      setPendingTimedOut(false)
      setRefreshing(false)
      setLoadErrorDetail(formatStudyErrorDetail(error, tRef.current))
      setLoadFailed(true)
    }

    void Promise.resolve(getStudyMode(ctrl.signal))
      .then((mode) => {
        if (!ctrl.signal.aborted && isClientStudyPedagogyMode(mode)) {
          setStudyModeState(mode)
        }
      })
      .catch((error: unknown) => {
        if (!ctrl.signal.aborted) {
          console.warn('[avenlo-study] optional study mode read failed:', error)
        }
      })

    let request: Promise<StudyWorkbenchOverview>
    try {
      request = Promise.resolve(loadOverview(STUDY_OVERVIEW_LIMIT, ctrl.signal))
    } catch (error: unknown) {
      handleFailure(error)
      return () => {
        clearPendingTimer()
        ctrl.abort()
      }
    }

    void request
      .then((next: unknown) => {
        clearPendingTimer()
        if (ctrl.signal.aborted) return
        if (!isStudyWorkbenchOverviewShape(next)) {
          handleFailure(new RemoteError('avenlo-study/invalid-overview', tRef.current('errorFallback'), {}))
          return
        }
        setPendingTimedOut(false)
        setRefreshing(false)
        setOverview(next)
      })
      .catch(handleFailure)

    return () => {
      clearPendingTimer()
      ctrl.abort()
    }
  }, [available, getStudyMode, loadOverview, reloadNonce, tRef])

  const handleSelectStudyMode = useCallback((nextMode: StudyPedagogyMode): void => {
    if (savingMode || nextMode === studyMode) return
    const prevMode = studyMode
    const ctrl = new AbortController()
    modeCtrlRef.current?.abort()
    modeCtrlRef.current = ctrl
    setStudyModeState(nextMode)
    setSavingMode(true)
    void Promise.resolve(setStudyMode(nextMode, ctrl.signal))
      .then(() => {
        if (ctrl.signal.aborted || !mountedRef.current) return
        showToast(tRef.current('studyModeSaved', { mode: tRef.current(STUDY_MODE_KEYS[nextMode]) }))
      })
      .catch((error: unknown) => {
        if (ctrl.signal.aborted || !mountedRef.current) return
        setStudyModeState(prevMode)
        showToast(
          isRemoteUnavailableError(error)
            ? tRef.current('studyModeUnavailable')
            : tRef.current('studyModeFailed'),
        )
      })
      .finally(() => {
        if (modeCtrlRef.current === ctrl) {
          modeCtrlRef.current = null
        }
        if (!ctrl.signal.aborted && mountedRef.current) {
          setSavingMode(false)
        }
      })
  }, [mountedRef, savingMode, setStudyMode, showToast, studyMode, tRef])

  return {
    available,
    overview,
    studyMode,
    savingMode,
    refreshing,
    pendingTimedOut,
    loadFailed,
    loadErrorDetail,
    triggerRefresh,
    handleSelectStudyMode,
  }
}
