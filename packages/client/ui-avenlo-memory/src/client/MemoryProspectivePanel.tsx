/** 神经科学前瞻性记忆（Next-Time Reminders）消费端管理面板。 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type React from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { MemoryKey, NS } from './locales.ts'
import type { CreateProspectiveTriggerPayload, ProspectiveTriggerItem } from './types.ts'
import { formatFriendlyMemoryError } from './ui-helpers.ts'
import v3Css from './MemoryV3.module.css'

/** {@link MemoryProspectivePanel} 组件属性。 */
export interface MemoryProspectivePanelProps {
  readonly t: TranslateNS<typeof NS>
  readonly revision?: number
  readonly workspaceId?: string | undefined
  readonly hideWhenEmpty?: boolean | undefined
  readonly listTriggers: (signal: AbortSignal, workspaceId?: string) => Promise<readonly ProspectiveTriggerItem[]>
  readonly addTrigger: (
    input: CreateProspectiveTriggerPayload,
    signal: AbortSignal,
    workspaceId?: string,
  ) => Promise<ProspectiveTriggerItem>
  readonly resolveTrigger: (id: string, signal: AbortSignal, workspaceId?: string) => Promise<ProspectiveTriggerItem | undefined>
  readonly snoozeTrigger?: ((
    id: string,
    snoozeUntil: string,
    signal: AbortSignal,
    workspaceId?: string,
  ) => Promise<ProspectiveTriggerItem | undefined>) | undefined
  readonly removeTrigger: (id: string, signal: AbortSignal, workspaceId?: string) => Promise<boolean>
}

type ProspectiveUiType = 'topic_mention' | 'workspace_enter' | 'time_window' | 'before_action'
type ProspectiveUiCadence = 'once' | 'recurring' | 'until_resolved'

const TYPE_LABEL_KEYS: Readonly<Record<ProspectiveUiType, MemoryKey>> = {
  topic_mention: 'prospectiveTypeTopic',
  workspace_enter: 'prospectiveTypeWorkspace',
  time_window: 'prospectiveTypeTimeWindow',
  before_action: 'prospectiveTypeAction',
}

const CADENCE_LABEL_KEYS: Readonly<Record<ProspectiveUiCadence, MemoryKey>> = {
  once: 'prospectiveCadenceOnce',
  recurring: 'prospectiveCadenceRecurring',
  until_resolved: 'prospectiveCadenceUntilResolved',
}

/** 展示并管理前瞻性记忆触发器（当提到/进入/处于时间窗 X 时提醒我 Y，支持循环与推迟）。 */
export function MemoryProspectivePanel(props: MemoryProspectivePanelProps): React.ReactElement | null {
  const {
    t, revision = 0, workspaceId, hideWhenEmpty = false,
    listTriggers, addTrigger, resolveTrigger, snoozeTrigger, removeTrigger,
  } = props
  const [items, setItems] = useState<readonly ProspectiveTriggerItem[]>([])
  const [triggerType, setTriggerType] = useState<ProspectiveUiType>('topic_mention')
  const [cadence, setCadence] = useState<ProspectiveUiCadence>('once')
  const [condition, setCondition] = useState('')
  const [actionPrompt, setActionPrompt] = useState('')
  const [busy, setBusy] = useState(false)
  const [errorDetail, setErrorDetail] = useState<string | null>(null)
  const opController = useRef<AbortController | null>(null)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      opController.current?.abort()
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    const readList = workspaceId !== undefined ? listTriggers(controller.signal, workspaceId) : listTriggers(controller.signal)
    void readList.then(
      (list) => {
        if (!controller.signal.aborted && mounted.current) {
          setItems(list)
          setErrorDetail(null)
        }
      },
      (error: unknown) => {
        if (!controller.signal.aborted && mounted.current) {
          setErrorDetail(formatFriendlyMemoryError(error, t('prospectiveLoadFailed')))
        }
      },
    )
    return () => { controller.abort() }
  }, [listTriggers, workspaceId, revision, t])

  const runMutation = useCallback(async (fn: (signal: AbortSignal) => Promise<void>): Promise<void> => {
    if (busy) return
    opController.current?.abort()
    const controller = new AbortController()
    opController.current = controller
    setBusy(true)
    setErrorDetail(null)
    try {
      await fn(controller.signal)
      const latest = workspaceId !== undefined ? await listTriggers(controller.signal, workspaceId) : await listTriggers(controller.signal)
      if (!controller.signal.aborted && mounted.current) setItems(latest)
    } catch (error: unknown) {
      if (!controller.signal.aborted && mounted.current) {
        setErrorDetail(formatFriendlyMemoryError(error, t('prospectiveSaveFailed')))
      }
    } finally {
      if (!controller.signal.aborted && mounted.current) setBusy(false)
      if (opController.current === controller) opController.current = null
    }
  }, [busy, listTriggers, t, workspaceId])

  const handleSnoozeClick = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const id = event.currentTarget.dataset.triggerId
    if (id === undefined || snoozeTrigger === undefined) return
    const snoozeUntil = new Date(Date.now() + 60 * 60_000).toISOString()
    void runMutation(async (s) => {
      if (workspaceId !== undefined) await snoozeTrigger(id, snoozeUntil, s, workspaceId)
      else await snoozeTrigger(id, snoozeUntil, s)
    })
  }, [runMutation, snoozeTrigger, workspaceId])

  const handleResolveClick = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const id = event.currentTarget.dataset.triggerId
    if (id === undefined) return
    void runMutation(async (s) => {
      if (workspaceId !== undefined) await resolveTrigger(id, s, workspaceId)
      else await resolveTrigger(id, s)
    })
  }, [resolveTrigger, runMutation, workspaceId])

  const handleRemoveClick = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const id = event.currentTarget.dataset.triggerId
    if (id === undefined) return
    void runMutation(async (s) => {
      if (workspaceId !== undefined) await removeTrigger(id, s, workspaceId)
      else await removeTrigger(id, s)
    })
  }, [removeTrigger, runMutation, workspaceId])

  const handleSubmit = (event: React.SyntheticEvent<HTMLFormElement>): void => {
    event.preventDefault()
    const cleanCond = condition.trim()
    const cleanAct = actionPrompt.trim()
    if (cleanCond.length === 0 || cleanAct.length === 0) return
    void runMutation(async (signal) => {
      const input: CreateProspectiveTriggerPayload = { triggerType, condition: cleanCond, actionPrompt: cleanAct, cadence }
      if (workspaceId !== undefined) await addTrigger(input, signal, workspaceId)
      else await addTrigger(input, signal)
      if (!signal.aborted && mounted.current) {
        setCondition('')
        setActionPrompt('')
      }
    })
  }

  const formatStatus = (item: ProspectiveTriggerItem): string => {
    if (item.status === 'resolved') return t('prospectiveStatusResolved')
    if (item.status === 'snoozed') return t('prospectiveStatusSnoozed')
    if (item.fireCount > 0) return t('prospectiveStatusFired', { count: item.fireCount })
    return t('prospectiveStatusArmed')
  }

  if (hideWhenEmpty && items.length === 0 && errorDetail === null) return null

  return (
    <section aria-label={t('prospectivePanelTitle')} data-avenlo-prospective-panel="">
      {errorDetail !== null && <div className={v3Css.prospectiveError} role="alert">{errorDetail}</div>}
      <details className={v3Css.prospectiveCard}>
        <summary className={v3Css.prospectiveTitle}>
          {t('prospectivePanelTitle')}{items.length > 0 && <span className={v3Css.sceneCount}>{items.length}</span>}
        </summary>
        <p className={v3Css.prospectiveHint}>{t('prospectivePanelHint')}</p>

        <form className={v3Css.prospectiveForm} onSubmit={handleSubmit}>
          <select
            aria-label={t('prospectiveTypeLabel')}
            className={v3Css.prospectiveSelect}
            value={triggerType}
            onChange={(e) => {
              const val = e.target.value
              if (val === 'topic_mention' || val === 'workspace_enter' || val === 'time_window' || val === 'before_action') {
                setTriggerType(val)
              }
            }}
          >
            {(['topic_mention', 'workspace_enter', 'time_window', 'before_action'] as const).map(kind => (
              <option key={kind} value={kind}>{t(TYPE_LABEL_KEYS[kind])}</option>
            ))}
          </select>
          <select
            aria-label={t('prospectiveCadenceLabel')}
            className={v3Css.prospectiveSelect}
            value={cadence}
            onChange={(e) => {
              const val = e.target.value
              if (val === 'once' || val === 'recurring' || val === 'until_resolved') setCadence(val)
            }}
          >
            {(['once', 'recurring', 'until_resolved'] as const).map(item => (
              <option key={item} value={item}>{t(CADENCE_LABEL_KEYS[item])}</option>
            ))}
          </select>
          <input
            type="text"
            className={v3Css.prospectiveInput}
            placeholder={triggerType === 'time_window' ? t('prospectiveConditionTimePlaceholder') : t('prospectiveConditionPlaceholder')}
            aria-label={t('prospectiveConditionPlaceholder')}
            value={condition}
            onChange={(e) => { setCondition(e.target.value) }}
            maxLength={140}
          />
          <input
            type="text"
            className={v3Css.prospectiveInput}
            placeholder={t('prospectiveActionPlaceholder')}
            aria-label={t('prospectiveActionPlaceholder')}
            value={actionPrompt}
            onChange={(e) => { setActionPrompt(e.target.value) }}
            maxLength={240}
          />
          <Button size="sm" variant="primary" type="submit" disabled={busy || !condition.trim() || !actionPrompt.trim()}>
            {t('prospectiveAddBtn')}
          </Button>
        </form>

        {items.length === 0 ? (
          <div className={v3Css.prospectiveEmpty}>{t('prospectiveEmpty')}</div>
        ) : (
          <div className={v3Css.prospectiveList}>
            {items.map(item => (
              <div key={item.id} className={v3Css.prospectiveItem} data-trigger-id={item.id}>
                <div className={v3Css.prospectiveItemCopy}>
                  <span className={v3Css.prospectiveStatus} data-status={item.status}>{formatStatus(item)}</span>
                  <strong>{item.condition}</strong>
                  <span>{'→'}</span>
                  <span>{item.actionPrompt}</span>
                </div>
                <div className={v3Css.prospectiveItemActions}>
                  {item.status !== 'resolved' && snoozeTrigger !== undefined && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      data-trigger-id={item.id}
                      onClick={handleSnoozeClick}
                    >
                      {t('prospectiveSnoozeBtn')}
                    </Button>
                  )}
                  {item.status !== 'resolved' && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      data-trigger-id={item.id}
                      onClick={handleResolveClick}
                    >
                      {t('prospectiveResolveBtn')}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    data-trigger-id={item.id}
                    onClick={handleRemoveClick}
                  >
                    {t('prospectiveDeleteBtn')}
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </details>
    </section>
  )
}
