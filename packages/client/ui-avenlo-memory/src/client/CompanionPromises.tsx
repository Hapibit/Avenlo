/** Merges live companion promises into the personal to-do tab without disturbing standalone to-do persistence. */
import type React from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { LifeCommand } from '@deepseek-ai/dsh-avenlo-companion/types'
import { resolveDiaryLocale, translateDiary } from './companion-diary-locales.ts'
import type { MemoryKey } from './locales.ts'
import type { MemoryEntryProps } from './MemoryEntry.tsx'
import { lifestyleAddress } from './resource.ts'
import type { MemoryChangeSubscription } from './types.ts'
import { formatFriendlyMemoryError } from './ui-helpers.ts'
import css from './PersonalTodos.module.css'

/** Props accepted by {@link CompanionPromises}. */
export interface CompanionPromisesProps {
  active: boolean
  useResource: MemoryEntryProps['useResource']
  t: (key: MemoryKey, params?: Record<string, string | number>) => string
  locale?: string | undefined
  companionActions?: MemoryEntryProps['companionActions']
  subscribeChanges?: MemoryChangeSubscription | undefined
  onPromisesChanged?: (() => void) | undefined
  onManagePromises?: (() => void) | undefined
}

function localDay(now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

function formatDueAt(dueAt: number): string {
  const d = new Date(dueAt)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/**
 * Render pending/settled companion promises inside the personal to-do tab when live companion actions are mounted.
 * @param props - Tab active flag, resource reader, translator, and companion actions.
 * @returns The companion promises card, or `null` when unavailable or empty.
 */
export function CompanionPromises({
  active,
  useResource,
  t,
  locale = 'zh',
  companionActions,
  subscribeChanges,
  onPromisesChanged,
  onManagePromises,
}: CompanionPromisesProps) {
  const [busyId, setBusyId] = useState<string | null>(null)
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [celebration, setCelebration] = useState<string | null>(null)
  const [revision, setRevision] = useState(0)
  const [nowMs, setNowMs] = useState(() => Date.now())
  const controllerRef = useRef<AbortController | null>(null)
  const celebrationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const clearCelebrationTimer = useCallback(() => {
    if (celebrationTimerRef.current !== null) {
      clearTimeout(celebrationTimerRef.current)
      celebrationTimerRef.current = null
    }
  }, [])
  useEffect(() => {
    if (!active) {
      controllerRef.current?.abort()
      controllerRef.current = null
      clearCelebrationTimer()
      setBusyId(null)
      setConfirmRemoveId(null)
      setCelebration(null)
    }
    return () => {
      controllerRef.current?.abort()
      controllerRef.current = null
      clearCelebrationTimer()
    }
  }, [active, clearCelebrationTimer])
  useEffect(() => {
    if (!active || subscribeChanges === undefined || companionActions?.applyLife === undefined) return
    const subController = new AbortController()
    let debounceTimer: ReturnType<typeof setTimeout> | null = null
    subscribeChanges((scope) => {
      // Unrelated memory mutations do not change companion promises; skip rebuilding lifestyleAddress.
      if (scope === 'memory') return
      if (subController.signal.aborted) return
      if (debounceTimer !== null) clearTimeout(debounceTimer)
      debounceTimer = setTimeout(() => {
        debounceTimer = null
        if (!subController.signal.aborted) setRevision(value => value + 1)
      }, 100)
    }, subController.signal)
    return () => {
      if (debounceTimer !== null) clearTimeout(debounceTimer)
      subController.abort()
    }
  }, [active, subscribeChanges, companionActions?.applyLife])
  useEffect(() => {
    if (!active) return
    let timer: number | undefined
    const tick = () => {
      if (timer !== undefined) window.clearTimeout(timer)
      const current = Date.now()
      setNowMs(current)
      timer = window.setTimeout(tick, 60_000 - (current % 60_000))
    }
    tick()
    const onVisible = () => {
      if (document.visibilityState !== 'hidden') tick()
    }
    window.addEventListener('focus', tick)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      if (timer !== undefined) window.clearTimeout(timer)
      window.removeEventListener('focus', tick)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [active])
  const day = localDay(new Date(nowMs))
  const resource = useResource<'avenlolifestyle'>(active && companionActions?.applyLife !== undefined ? lifestyleAddress(day, day.slice(0, 7), revision) : '')
  const livePromises = active && companionActions?.applyLife !== undefined && resource.status === 'live'
    ? resource.value?.life.promises
    : undefined

  useEffect(() => {
    if (confirmRemoveId === null || livePromises === undefined) return
    if (!livePromises.some(item => item.id === confirmRemoveId)) {
      setConfirmRemoveId(null)
    }
  }, [confirmRemoveId, livePromises])

  const diaryLocale = resolveDiaryLocale(locale)
  const applyLife = companionActions?.applyLife
  const runPromiseAction = useCallback((id: string, command: LifeCommand, onSuccess?: () => void) => {
    if (applyLife === undefined) return
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    setBusyId(id)
    setConfirmRemoveId(null)
    setError(null)
    void applyLife(command, controller.signal).then(() => {
      if (!controller.signal.aborted) {
        onSuccess?.()
        setRevision(value => value + 1)
        onPromisesChanged?.()
      }
    }, (err: unknown) => {
      if (!controller.signal.aborted) setError(formatFriendlyMemoryError(err, t('lifeActionFailed')))
    }).finally(() => {
      if (controllerRef.current === controller) {
        controllerRef.current = null
        setBusyId(null)
      }
    })
  }, [applyLife, onPromisesChanged, t])
  const updateStatus = useCallback((id: string, status: 'pending' | 'done' | 'missed') => {
    runPromiseAction(id, { kind: 'promise-status', id, status }, () => {
      if (status === 'done') {
        clearCelebrationTimer()
        setCelebration(translateDiary(diaryLocale, 'promiseKeptFeedback'))
        celebrationTimerRef.current = setTimeout(() => {
          celebrationTimerRef.current = null
          setCelebration(null)
        }, 4_500)
      } else {
        clearCelebrationTimer()
        setCelebration(null)
      }
    })
  }, [clearCelebrationTimer, diaryLocale, runPromiseAction])
  const removePromise = useCallback((id: string) => {
    runPromiseAction(id, { kind: 'promise-remove', id }, () => {
      clearCelebrationTimer()
      setCelebration(null)
    })
  }, [clearCelebrationTimer, runPromiseAction])
  const handleRetryLoad = useCallback(() => { setRevision(value => value + 1) }, [])
  const handleDismissCelebration = useCallback(() => {
    clearCelebrationTimer()
    setCelebration(null)
  }, [clearCelebrationTimer])
  const handleDismissError = useCallback(() => { setError(null) }, [])
  const handleMarkDoneClick = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const id = event.currentTarget.dataset.promiseId
    if (id !== undefined) updateStatus(id, 'done')
  }, [updateStatus])
  const handleMarkMissedClick = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const id = event.currentTarget.dataset.promiseId
    if (id !== undefined) updateStatus(id, 'missed')
  }, [updateStatus])
  const handleUndoDoneClick = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const id = event.currentTarget.dataset.promiseId
    if (id !== undefined) updateStatus(id, 'pending')
  }, [updateStatus])
  const handleConfirmRemoveClick = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const id = event.currentTarget.dataset.promiseId
    if (id !== undefined) removePromise(id)
  }, [removePromise])
  const handleCancelRemoveClick = useCallback(() => { setConfirmRemoveId(null) }, [])
  const handleRequestRemoveClick = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const id = event.currentTarget.dataset.promiseId
    if (id !== undefined) setConfirmRemoveId(id)
  }, [])

  if (!active || applyLife === undefined) return null
  if (resource.status === 'failed') {
    const loadError = formatFriendlyMemoryError(resource.failure, t('lifeReadFailed'))
    return <section className={css.card} aria-label={t('companionPromisesHeading')}>
      <header className={css.header}>
        <h2>{t('companionPromisesHeading')}</h2>
      </header>
      <div className={css.alert} role="alert">
        <div><strong>{t('lifeReadFailed')}</strong><p>{loadError}</p></div>
        <Button size="sm" variant="outline" onClick={handleRetryLoad}>{t('lifeRetry')}</Button>
      </div>
    </section>
  }
  if (resource.status !== 'live' || resource.value === undefined) return null
  const promises = resource.value.life.promises
  if (promises.length === 0) return null

  const isOverdue = (promise: (typeof promises)[number]): boolean => (
    promise.status === 'pending' && promise.dueAt > 0 && promise.dueAt < nowMs
  )
  const orderedPromises = promises.slice().sort((a, b) => {
    const rank = (item: (typeof promises)[number]): number => {
      if (item.status !== 'pending') return 3
      if (item.dueAt > 0 && item.dueAt < nowMs) return 0
      if (item.dueAt > 0) return 1
      return 2
    }
    const diff = rank(a) - rank(b)
    if (diff !== 0) return diff
    if (a.status === 'pending' && b.status === 'pending' && a.dueAt > 0 && b.dueAt > 0 && a.dueAt !== b.dueAt) {
      return a.dueAt - b.dueAt
    }
    return 0
  })
  const pendingPromises = orderedPromises.filter(item => item.status === 'pending')
  const settledPromises = orderedPromises.filter(item => item.status !== 'pending')
  const pendingCount = pendingPromises.length
  const overdueCount = pendingPromises.filter(isOverdue).length

  const renderPromiseRow = (promise: (typeof promises)[number]) => {
    const overdue = isOverdue(promise)
    return (
      <li
        key={promise.id}
        className={css.row}
        data-done={promise.status === 'done'}
        data-overdue={overdue ? 'true' : undefined}
      >
        <div className={css.check}>
          <span className={css.text}>{promise.text}</span>
        </div>
        <div className={css.rowMeta}>
          {promise.dueAt > 0 && (
            <span className={css.promiseDueReadout} data-overdue={overdue ? 'true' : undefined}>
              {overdue && <span>{translateDiary(diaryLocale, 'promiseOverdueBadge')}</span>}
              <span>{t('lifePromiseDueAt', { time: formatDueAt(promise.dueAt) })}</span>
            </span>
          )}
          <span className={css.promiseStatusReadout} data-status={promise.status}>
            {t(promise.status === 'done' ? 'lifeDone' : promise.status === 'missed' ? 'lifeMissed' : 'lifePending')}
          </span>
          <div className={css.rowActions}>
            {promise.status === 'pending' && confirmRemoveId !== promise.id && <>
              <Button size="sm" variant="outline" className={css.compactAction} disabled={busyId !== null}
                data-promise-id={promise.id} onClick={handleMarkDoneClick}>{t('lifeMarkDone')}</Button>
              <Button size="sm" variant="ghost" className={css.compactAction} disabled={busyId !== null}
                data-promise-id={promise.id} onClick={handleMarkMissedClick}>{t('lifeMarkMissed')}</Button>
            </>}
            {promise.status !== 'pending' && confirmRemoveId !== promise.id && (
              <Button size="sm" variant="ghost" className={css.compactAction} disabled={busyId !== null}
                data-promise-id={promise.id} onClick={handleUndoDoneClick}>{t('lifeUndoPromiseDone')}</Button>
            )}
            {confirmRemoveId === promise.id ? <>
              <Button size="sm" variant="ghost" className={`${css.compactAction} ${css.dangerAction}`} disabled={busyId !== null}
                data-promise-id={promise.id} onClick={handleConfirmRemoveClick}>{t('lifeConfirmRemove')}</Button>
              <Button size="sm" variant="ghost" className={css.compactAction} disabled={busyId !== null}
                onClick={handleCancelRemoveClick}>{t('cancelSettings')}</Button>
            </> : <Button size="sm" variant="ghost" className={`${css.compactAction} ${css.dangerAction}`} disabled={busyId !== null}
              data-promise-id={promise.id} onClick={handleRequestRemoveClick}>{t('lifeRemove')}</Button>}
          </div>
        </div>
      </li>
    )
  }

  return <section className={css.card} aria-label={t('companionPromisesHeading')}>
    <header className={css.header}>
      <div className={css.headerTitleGroup}>
        <h2>{t('companionPromisesHeading')}</h2>
        {overdueCount > 0 && (
          <span className={css.overdueBadge} data-avenlo-promise-overdue-badge="">
            {translateDiary(diaryLocale, 'todoOverdueCount', { count: overdueCount })}
          </span>
        )}
      </div>
      <div className={css.headerActions}>
        <span className={css.groupCount} data-avenlo-promise-pending-count="">
          {pendingCount} {t('lifePending')}
        </span>
        {onManagePromises !== undefined && (
          <button type="button" className={css.manageLink} onClick={onManagePromises}>
            {translateDiary(diaryLocale, 'promiseManageInLife')}
          </button>
        )}
      </div>
    </header>
    {celebration !== null && (
      <div className={css.celebrationToast} role="status" aria-live="polite" data-avenlo-promise-celebration="">
        <span>{celebration}</span>
        <Button
          size="sm"
          variant="ghost"
          className={css.compactAction}
          onClick={handleDismissCelebration}
        >
          {t('close')}
        </Button>
      </div>
    )}
    {error !== null && (
      <div className={css.alert} role="alert">
        <div><strong>{t('lifeActionFailed')}</strong><p>{error}</p></div>
        <Button size="sm" variant="outline" onClick={handleDismissError}>{t('close')}</Button>
      </div>
    )}
    {pendingPromises.length > 0 && (
      <div className={css.group} data-promise-group="pending">
        <div className={css.groupHeader}>
          <span className={css.groupLabel}>{t('lifePromisesPendingGroup')}</span>
          <span className={css.groupCount}>{pendingPromises.length}</span>
        </div>
        <ul className={css.list}>{pendingPromises.map(renderPromiseRow)}</ul>
      </div>
    )}
    {settledPromises.length > 0 && (
      <div className={css.group} data-promise-group="settled">
        <div className={css.groupHeader}>
          <span className={css.groupLabel}>{t('lifePromisesSettledGroup')}</span>
          <span className={css.groupCount}>{settledPromises.length}</span>
        </div>
        <ul className={css.list}>{settledPromises.map(renderPromiseRow)}</ul>
      </div>
    )}
  </section>
}
