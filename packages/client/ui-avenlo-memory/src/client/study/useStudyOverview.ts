/**
 * Stateful data and live-invalidation hook for `StudyWorkbenchPage`.
 */
import type React from 'react'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { StudyWorkbenchOverview } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { StudyWorkbenchPageProps } from '../contract/study-contract.ts'
import { isStudyWorkbenchOverviewShape } from './study-helpers.ts'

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

/** Input callbacks supplied from `StudyWorkbenchPageProps` into {@link useStudyOverview}. */
export interface UseStudyOverviewOptions {
  readonly tRef: React.RefObject<StudyWorkbenchPageProps['t']>
  readonly available: boolean
  readonly getAvailable?: (() => boolean) | undefined
  readonly subscribeAvailable?: ((listener: () => void) => () => void) | undefined
  readonly loadOverview: StudyWorkbenchPageProps['loadOverview']
  readonly subscribeChanges: StudyWorkbenchPageProps['subscribeChanges']
}

/** Reactive state and actions returned by {@link useStudyOverview}. */
export interface UseStudyOverviewResult {
  readonly available: boolean
  readonly overview: StudyWorkbenchOverview | null
  readonly refreshing: boolean
  readonly pendingTimedOut: boolean
  readonly loadFailed: boolean
  readonly loadErrorDetail: string | null
  readonly triggerRefresh: () => void
}

/**
 * Manage Study Workbench availability, live revision subscriptions, overview fetches,
 * and timeout/error states.
 * @param options - Bound RPC callbacks and availability store hooks.
 * @returns Current study overview state and refresh callback.
 */
export function useStudyOverview({
  tRef,
  available: availableProp,
  getAvailable,
  subscribeAvailable,
  loadOverview,
  subscribeChanges,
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
  const [refreshing, setRefreshing] = useState<boolean>(false)
  const [pendingTimedOut, setPendingTimedOut] = useState<boolean>(false)
  const [loadFailed, setLoadFailed] = useState<boolean>(false)
  const [loadErrorDetail, setLoadErrorDetail] = useState<string | null>(null)
  const [reloadNonce, setReloadNonce] = useState<number>(0)

  const overviewRef = useRef<StudyWorkbenchOverview | null>(null)
  overviewRef.current = overview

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
  }, [available, loadOverview, reloadNonce, tRef])

  return {
    available,
    overview,
    refreshing,
    pendingTimedOut,
    loadFailed,
    loadErrorDetail,
    triggerRefresh,
  }
}
