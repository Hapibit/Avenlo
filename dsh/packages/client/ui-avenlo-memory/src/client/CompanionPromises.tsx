/** Merges live companion promises into the personal to-do tab without disturbing standalone to-do persistence. */
import { useEffect, useRef, useState } from 'react'
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { MemoryKey } from './locales.ts'
import type { MemoryEntryProps } from './MemoryEntry.tsx'
import { lifestyleAddress } from './resource.ts'
import { formatFriendlyMemoryError } from './ui-helpers.ts'
import css from './PersonalTodos.module.css'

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
export function CompanionPromises({ active, useResource, t, companionActions }: {
  active: boolean
  useResource: MemoryEntryProps['useResource']
  t: (key: MemoryKey, params?: Record<string, string | number>) => string
  companionActions?: MemoryEntryProps['companionActions']
}) {
  const [busyId, setBusyId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [revision, setRevision] = useState(0)
  const controllerRef = useRef<AbortController | null>(null)
  useEffect(() => {
    if (!active) {
      controllerRef.current?.abort()
      controllerRef.current = null
      setBusyId(null)
    }
    return () => {
      controllerRef.current?.abort()
      controllerRef.current = null
    }
  }, [active])
  const day = localDay()
  const resource = useResource<'avenlolifestyle'>(active && companionActions?.applyLife !== undefined ? lifestyleAddress(day, day.slice(0, 7), revision) : '')

  if (!active || companionActions?.applyLife === undefined || resource.status !== 'live' || resource.value === undefined) {
    return null
  }
  const promises = resource.value.life.promises
  if (promises.length === 0) return null

  const applyLife = companionActions.applyLife
  const updateStatus = (id: string, status: 'done' | 'missed') => {
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    setBusyId(id)
    setError(null)
    void applyLife({ kind: 'promise-status', id, status }, controller.signal).then(() => {
      if (!controller.signal.aborted) setRevision(value => value + 1)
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
      <h2>{t('companionPromisesHeading')}</h2>
      <Tag tone="info">{promises.filter(item => item.status === 'pending').length} {t('lifePending')}</Tag>
    </header>
    {error !== null && (
      <div className={css.alert} role="alert">
        <div><strong>{t('lifeActionFailed')}</strong><p>{error}</p></div>
        <Button size="sm" variant="outline" onClick={() => { setError(null) }}>{t('close')}</Button>
      </div>
    )}
    <ul className={css.list}>
      {promises.map(promise => <li key={promise.id} className={css.row} data-done={promise.status === 'done'}>
        <div className={css.check}>
          <span className={css.text}>{promise.text}</span>
        </div>
        <div className={css.rowMeta}>
          {promise.dueAt > 0 && <span className={css.dueChip}>{t('lifePromiseDueAt', { time: formatDueAt(promise.dueAt) })}</span>}
          <Tag tone={promise.status === 'done' ? 'success' : promise.status === 'missed' ? 'warning' : 'neutral'}>
            {t(promise.status === 'done' ? 'lifeDone' : promise.status === 'missed' ? 'lifeMissed' : 'lifePending')}
          </Tag>
          {promise.status === 'pending' && <div className={css.rowActions}>
            <Button size="sm" variant="outline" className={css.compactAction} disabled={busyId !== null}
              onClick={() => { updateStatus(promise.id, 'done') }}>{t('lifeMarkDone')}</Button>
            <Button size="sm" variant="ghost" className={css.compactAction} disabled={busyId !== null}
              onClick={() => { updateStatus(promise.id, 'missed') }}>{t('lifeMarkMissed')}</Button>
          </div>}
        </div>
      </li>)}
    </ul>
  </section>
}
