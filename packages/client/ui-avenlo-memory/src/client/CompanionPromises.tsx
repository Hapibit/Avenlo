/** Merges live companion promises into the personal to-do tab without disturbing standalone to-do persistence. */
import { useEffect, useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import { detectDiaryLocale, translateDiary } from './companion-diary-locales.ts'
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
  companionActions?: MemoryEntryProps['companionActions']
  subscribeChanges?: MemoryChangeSubscription | undefined
  onPromisesChanged?: (() => void) | undefined
  onManagePromises?: (() => void) | undefined
}

function localDay(): string {
  const now = new Date()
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
  companionActions,
  subscribeChanges,
  onPromisesChanged,
  onManagePromises,
}: CompanionPromisesProps) {
  const [busyId, setBusyId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [celebration, setCelebration] = useState<string | null>(null)
  const [revision, setRevision] = useState(0)
  const controllerRef = useRef<AbortController | null>(null)
  const celebrationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const clearCelebrationTimer = () => {
    if (celebrationTimerRef.current !== null) {
      clearTimeout(celebrationTimerRef.current)
      celebrationTimerRef.current = null
    }
  }
  useEffect(() => {
    if (!active) {
      controllerRef.current?.abort()
      controllerRef.current = null
      clearCelebrationTimer()
      setBusyId(null)
      setCelebration(null)
    }
    return () => {
      controllerRef.current?.abort()
      controllerRef.current = null
      clearCelebrationTimer()
    }
  }, [active])
  useEffect(() => {
    if (!active || subscribeChanges === undefined || companionActions?.applyLife === undefined) return
    const subController = new AbortController()
    let debounceTimer: ReturnType<typeof setTimeout> | null = null
    subscribeChanges(() => {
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
  const day = localDay()
  const resource = useResource<'avenlolifestyle'>(active && companionActions?.applyLife !== undefined ? lifestyleAddress(day, day.slice(0, 7), revision) : '')

  if (!active || companionActions?.applyLife === undefined || resource.status !== 'live' || resource.value === undefined) {
    return null
  }
  const promises = resource.value.life.promises
  if (promises.length === 0) return null

  const nowMs = Date.now()
  const diaryLocale = detectDiaryLocale(t('close'))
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
  const pendingCount = promises.filter(item => item.status === 'pending').length
  const overdueCount = promises.filter(isOverdue).length

  const applyLife = companionActions.applyLife
  const updateStatus = (id: string, status: 'done' | 'missed') => {
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    setBusyId(id)
    setError(null)
    void applyLife({ kind: 'promise-status', id, status }, controller.signal).then(() => {
      if (!controller.signal.aborted) {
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
          onClick={() => {
            clearCelebrationTimer()
            setCelebration(null)
          }}
        >
          {t('close')}
        </Button>
      </div>
    )}
    {error !== null && (
      <div className={css.alert} role="alert">
        <div><strong>{t('lifeActionFailed')}</strong><p>{error}</p></div>
        <Button size="sm" variant="outline" onClick={() => { setError(null) }}>{t('close')}</Button>
      </div>
    )}
    <ul className={css.list}>
      {orderedPromises.map((promise) => {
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
                  {overdue ? `${translateDiary(diaryLocale, 'promiseOverdueBadge')} · ` : ''}
                  {t('lifePromiseDueAt', { time: formatDueAt(promise.dueAt) })}
                </span>
              )}
              <span className={css.promiseStatusReadout} data-status={promise.status}>
                {t(promise.status === 'done' ? 'lifeDone' : promise.status === 'missed' ? 'lifeMissed' : 'lifePending')}
              </span>
              {promise.status === 'pending' && <div className={css.rowActions}>
                <Button size="sm" variant="outline" className={css.compactAction} disabled={busyId !== null}
                  onClick={() => { updateStatus(promise.id, 'done') }}>{t('lifeMarkDone')}</Button>
                <Button size="sm" variant="ghost" className={css.compactAction} disabled={busyId !== null}
                  onClick={() => { updateStatus(promise.id, 'missed') }}>{t('lifeMarkMissed')}</Button>
              </div>}
            </div>
          </li>
        )
      })}
    </ul>
  </section>
}
