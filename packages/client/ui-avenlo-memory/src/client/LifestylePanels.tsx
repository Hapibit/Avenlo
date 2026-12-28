/** Adapted from dsh-dafeiyu-home@1.3.4 client.js BodyTab, DayTab,
 * DiaryCard, PromiseCard and ScheduleCard. Copyright (c) 2026 xingzhu, MIT.
 * State and generation remain owned by the existing Avenlo Host and Session.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, IconCloseOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { BodyPane } from './BodyPane.tsx'
import { LifePane } from './LifePane.tsx'
import { SchedulePane } from './SchedulePane.tsx'
import type { LifestylePanelsProps, Run } from './lifestyle-helpers.ts'
import type { LifeKey } from './lifestyle-locales.ts'
import { formatFriendlyMemoryError } from './ui-helpers.ts'
import css from './LifestylePanels.module.css'

export type { LifestylePanelsProps } from './lifestyle-helpers.ts'

/**
 * 渲染同一搭子的身体、生活和日程页，切页保留未保存的本地表单。
 * @param props - 宿主快照、所属会话生成回调及显式可取消操作；月份切换由父级读取对应快照。
 * @returns 不创建订阅或第二模型的三页内容；卸载时取消尚未结束的操作。
 */
export function LifestylePanels({
  active = true,
  locale,
  actionSessionId,
  sessionOptions,
  readDayPlan,
  tab,
  qqRemote,
  qqPane: QqPane,
  life,
  body,
  milestones,
  loading,
  error,
  t,
  ready,
  canGenerate,
  onLife,
  onConfigureAutoSchedule,
  onBody,
  onBodyAction,
  onGenerate,
  onRefresh,
  onMonthChange,
  currentDay,
  removeLifeHistory,
}: LifestylePanelsProps) {
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<LifeKey | null>(null)
  const [qqMounted, setQqMounted] = useState(tab === 'qq')
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => { pending.current?.abort() }, [])
  useEffect(() => {
    if (tab === 'qq') setQqMounted(true)
  }, [tab])
  useEffect(() => {
    setFailure(null)
    setFeedback(null)
  }, [tab])
  const handleDismissFailure = useCallback(() => { setFailure(null) }, [])
  useEffect(() => {
    if (!active) { pending.current?.abort(); pending.current = null; setBusy(false) }
  }, [active])
  const run = useCallback<Run>((operation, queued = false, done, quiet = false) => {
    if (pending.current || !ready || !active) return
    const request = new AbortController(); pending.current = request
    setBusy(true); setFailure(null); setFeedback(null)
    void (async () => {
      try {
        await operation(request.signal)
        if (!request.signal.aborted) { done?.(); if (!quiet) { setFeedback(queued ? 'lifeQueued' : 'lifeSaved'); if (!queued) onRefresh() } }
      } catch (cause) {
        if (!request.signal.aborted) setFailure(formatFriendlyMemoryError(cause, t('lifeActionFailed')))
      } finally {
        if (pending.current === request) pending.current = null
        if (!request.signal.aborted) setBusy(false)
      }
    })()
  }, [active, onRefresh, ready, t])
  const disabled = !active || !ready || busy
  return <div className={css.root}>
    {loading && <p role="status" className={css.statusText}>{t('lifeLoading')}</p>}
    {error && <div role="alert" className={css.alertBox}><span>{t('lifeReadFailed')} {error}</span> <Button size="sm" variant="outline" onClick={onRefresh}>{t('lifeRetry')}</Button></div>}
    {failure && (
      <div role="alert" className={css.alertText}>
        <span>{failure}</span>
        <Button
          size="sm"
          variant="ghost"
          className={css.alertDismiss}
          aria-label={t('lifeClose')}
          onClick={handleDismissFailure}
        >
          <IconCloseOutlineRegular size={14} />
        </Button>
      </div>
    )}
    {feedback && !loading && <p role="status" className={css.feedback} data-feedback={feedback}>{t(feedback)}</p>}
    <div className={css.paneWrap} hidden={tab !== 'body'}>
      <BodyPane body={body} t={t} disabled={disabled} run={run} onBody={onBody} onBodyAction={onBodyAction} onMonthChange={onMonthChange} />
    </div>
    <div className={css.paneWrap} hidden={tab !== 'life'}>
      <LifePane
        life={life}
        body={body}
        milestones={milestones}
        t={t}
        {...locale === undefined ? {} : { locale }}
        disabled={disabled}
        canGenerate={canGenerate}
        active={active && tab === 'life'}
        run={run}
        onLife={onLife}
        onConfigureAutoSchedule={onConfigureAutoSchedule}
        onGenerate={onGenerate}
        onRefresh={onRefresh}
        currentDay={currentDay}
        removeLifeHistory={removeLifeHistory}
        actionSessionId={actionSessionId}
        sessionOptions={sessionOptions}
      />
    </div>
    <div className={css.paneWrap} hidden={tab !== 'schedule'}>
      <SchedulePane
        active={active && tab === 'schedule'}
        readDayPlan={readDayPlan}
        life={life}
        t={t}
        disabled={disabled}
        canGenerate={canGenerate}
        hasScheduler={onConfigureAutoSchedule !== undefined}
        run={run}
        onLife={onLife}
        onGenerate={onGenerate}
        onRefresh={onRefresh}
        currentDay={currentDay}
      />
    </div>
    <div className={css.paneWrap} hidden={tab !== 'qq'}>
      {QqPane !== undefined && (qqMounted || tab === 'qq') && <QqPane remote={qqRemote} active={active && tab === 'qq'} sampleTabLabel={t('lifeQqCompanion')} />}
    </div>
  </div>
}
