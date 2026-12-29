import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { CompanionAmbientNow, CompanionGenerationKind } from '@deepseek-ai/dsh-avenlo-companion/types'
import { Button, SegmentedControl } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { MemoryEntryProps } from './MemoryEntry.tsx'
import { LifestylePanels } from './LifestylePanels.tsx'
import { lifestyleAddress } from './resource.ts'
import { formatFriendlyMemoryError, withOccurrenceKeys } from './ui-helpers.ts'
import type {
  CompanionBodyActionOutcome,
  CompanionLifestyleTab,
  CompanionLifestyleTabRequest,
  CompanionRelationshipMilestone,
  CompanionRootSessionOption,
} from './types.ts'
import css from './LifestylePanels.module.css'

/** 只接收入口已持有的官方资源钩子、本地化和宿主操作。 */
export type CompanionLifestyleProps =
  Pick<MemoryEntryProps, 'useResource' | 't' | 'companionActions' | 'actionSessionId'>
  & {
    active?: boolean
    locale?: string | undefined
    sessionOptions?: readonly CompanionRootSessionOption[]
    milestones?: readonly CompanionRelationshipMilestone[] | undefined
    refreshKey?: number | undefined
    requestedTab?: CompanionLifestyleTabRequest | undefined
    onOpenQq?: (() => void) | undefined
  }

function localDay(): string {
  const now = new Date()
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

function nextDayOf(day: string): string {
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(day)
  if (!parts) return day
  const d = new Date(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3]) + 1)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function formatNowSummary(
  ambient: CompanionAmbientNow,
  locationText: string | undefined,
): string {
  const activity = ambient.activity.trim()
  const location = ambient.location.trim()
  const seen = new Set<string>()
  const parts: string[] = []
  for (const raw of ambient.summary.split(/[·•●]/u)) {
    const part = raw.trim()
    if (part.length === 0) continue
    if (part === activity || (location.length > 0 && part === location)) continue
    if (seen.has(part)) continue
    seen.add(part)
    parts.push(part)
  }
  if (locationText !== undefined && locationText.trim().length > 0 && !seen.has(locationText.trim())) {
    parts.push(locationText.trim())
  }
  return parts.join('　')
}

/**
 * 通过框架资源展示同一搭子的身体、生活和作息；切换或卸载时由资源钩子释放读取。
 * @param props - 入口提供的资源、本地化及可取消宿主操作。
 * @returns 本地页签和现有生活面板；生成请求进入选定的原会话。
 */
export function CompanionLifestyle({
  useResource,
  t,
  locale,
  companionActions,
  actionSessionId,
  active = true,
  sessionOptions,
  milestones,
  refreshKey = 0,
  requestedTab,
  onOpenQq,
}: CompanionLifestyleProps) {
  const [tab, setTab] = useState<CompanionLifestyleTab>(
    requestedTab?.tab === 'qq' && onOpenQq !== undefined ? 'life' : (requestedTab?.tab ?? 'life'),
  )
  const [day, setDay] = useState(localDay)
  const [month, setMonth] = useState(() => day.slice(0, 7))
  const [revision, setRevision] = useState(0)
  const [ambient, setAmbient] = useState<CompanionAmbientNow | undefined>(undefined)
  const [timelineOpen, setTimelineOpen] = useState(false)
  const [lateBusy, setLateBusy] = useState(false)
  const [lateNotice, setLateNotice] = useState<{ kind: 'done' | 'error'; text: string } | null>(null)
  const mountedRef = useRef(true)
  const lateControllerRef = useRef<AbortController | null>(null)
  const lastBodyUpdateAtRef = useRef(Date.now())
  const tabId = useId()
  useEffect(() => {
    setLateNotice(null)
  }, [tab])
  useEffect(() => {
    if (requestedTab === undefined) return
    if (requestedTab.tab === 'qq' && onOpenQq !== undefined) {
      onOpenQq()
      return
    }
    setTab(requestedTab.tab)
  }, [onOpenQq, requestedTab?.token, requestedTab?.tab])
  const resource = useResource<'avenlolifestyle'>(
    active ? lifestyleAddress(day, month, revision + refreshKey) : '',
  )
  const ready = active && resource.status === 'live' && resource.value !== undefined
  const liveBody = resource.value?.body
  useEffect(() => {
    if (liveBody !== undefined) lastBodyUpdateAtRef.current = Date.now()
  }, [liveBody])
  useEffect(() => {
    if (!active || tab !== 'body') return
    const BODY_FALLBACK_REFRESH_MS = 60_000
    let timer: number | undefined
    const refreshIfStale = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      if (Date.now() - lastBodyUpdateAtRef.current < BODY_FALLBACK_REFRESH_MS) return
      lastBodyUpdateAtRef.current = Date.now()
      setRevision(value => value + 1)
    }
    const schedule = () => {
      if (timer !== undefined) window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        refreshIfStale()
        schedule()
      }, BODY_FALLBACK_REFRESH_MS)
    }
    const onVisible = () => {
      if (document.visibilityState !== 'hidden') refreshIfStale()
    }
    schedule()
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      if (timer !== undefined) window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [active, tab])
  const error = resource.status === 'failed' ? formatFriendlyMemoryError(resource.failure, t('lifeActionFailed')) : undefined
  const generate = companionActions?.generate
  const generateSilently = companionActions?.generateSilently
  const hasGenerate = generateSilently !== undefined || (actionSessionId !== undefined && generate !== undefined)
  const triggerGenerate = useCallback((kind: CompanionGenerationKind, targetDate: string, signal: AbortSignal): Promise<void> => {
    if (generateSilently !== undefined) return generateSilently(kind, targetDate, signal)
    if (actionSessionId !== undefined && generate !== undefined) return generate(actionSessionId, kind, targetDate, signal)
    return Promise.reject(new Error(t('lifeChooseSession')))
  }, [actionSessionId, generate, generateSilently, t])
  const runLateGenerate = useCallback((kind: 'diary' | 'dayplan', targetDate: string): void => {
    if (!hasGenerate || lateBusy) return
    lateControllerRef.current?.abort()
    const controller = new AbortController()
    lateControllerRef.current = controller
    setLateBusy(true)
    setLateNotice(null)
    void triggerGenerate(kind, targetDate, controller.signal).then(
      () => {
        if (lateControllerRef.current === controller) lateControllerRef.current = null
        if (!mountedRef.current || controller.signal.aborted) return
        setLateBusy(false)
        setLateNotice({ kind: 'done', text: t('lifeQueued') })
        setRevision(value => value + 1)
      },
      (cause: unknown) => {
        if (lateControllerRef.current === controller) lateControllerRef.current = null
        if (!mountedRef.current || controller.signal.aborted) return
        setLateBusy(false)
        setLateNotice({
          kind: 'error',
          text: formatFriendlyMemoryError(cause, t('lifeActionFailed')),
        })
      },
    )
  }, [hasGenerate, lateBusy, t, triggerGenerate])
  const configureAutoSchedule = companionActions?.configureAutoSchedule
  const tomorrow = nextDayOf(day)
  const handleLateDiaryClick = useCallback(() => { runLateGenerate('diary', day) }, [day, runLateGenerate])
  const handleLatePlanClick = useCallback(() => { runLateGenerate('dayplan', tomorrow) }, [runLateGenerate, tomorrow])
  const handleGenerate = useCallback(async (kind: CompanionGenerationKind, date: string, signal: AbortSignal) => {
    await triggerGenerate(kind, date, signal)
  }, [triggerGenerate])
  const handleConfigureAutoSchedule = useCallback((enabled: boolean, sessionId: string | null, signal: AbortSignal) => (
    configureAutoSchedule
      ? configureAutoSchedule(enabled, sessionId, signal).then(() => undefined)
      : Promise.resolve()
  ), [configureAutoSchedule])
  const handleReadDayPlan = useCallback((date: string, signal: AbortSignal) => (
    companionActions?.readDayPlan?.(date, signal) ?? Promise.reject(new Error(t('lifeActionFailed')))
  ), [companionActions, t])
  const handleLife = useCallback((command: Parameters<NonNullable<NonNullable<CompanionLifestyleProps['companionActions']>['applyLife']>>[0], signal: AbortSignal) => (
    companionActions?.applyLife?.(command, signal) ?? Promise.reject(new Error(t('lifeActionFailed')))
  ), [companionActions, t])
  const handleBody = useCallback((patch: Parameters<NonNullable<NonNullable<CompanionLifestyleProps['companionActions']>['updateBody']>>[0], signal: AbortSignal) => (
    companionActions?.updateBody?.(patch, signal) ?? Promise.reject(new Error(t('lifeActionFailed')))
  ), [companionActions, t])
  const handleBodyAction = useCallback((action: Parameters<NonNullable<NonNullable<CompanionLifestyleProps['companionActions']>['actBody']>>[0], signal: AbortSignal): Promise<CompanionBodyActionOutcome | void> => (
    companionActions?.actBody?.(action, day, signal) ?? Promise.reject(new Error(t('lifeActionFailed')))
  ), [companionActions, day, t])
  const handleRefresh = useCallback(() => { setRevision(value => value + 1) }, [])
  const handleOpenQqTab = useCallback(() => {
    if (onOpenQq !== undefined) onOpenQq()
    else setTab('qq')
  }, [onOpenQq])
  const availableSessions = sessionOptions ?? companionActions?.listRootSessions?.()
  const watchAmbient = companionActions?.watchAmbient
  const ambientOverview = companionActions?.ambientOverview
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      lateControllerRef.current?.abort()
      lateControllerRef.current = null
    }
  }, [])
  useEffect(() => {
    if (!active) {
      lateControllerRef.current?.abort()
      lateControllerRef.current = null
      setLateBusy(false)
    }
  }, [active])
  useEffect(() => {
    if (!active || (watchAmbient === undefined && ambientOverview === undefined)) {
      setAmbient(undefined)
      return
    }
    const controller = new AbortController()
    void (async () => {
      try {
        if (watchAmbient !== undefined) {
          for await (const frame of watchAmbient(controller.signal)) {
            if (controller.signal.aborted) return
            setAmbient(frame)
          }
        } else if (ambientOverview !== undefined) {
          const frame = await ambientOverview(controller.signal)
          if (!controller.signal.aborted) setAmbient(frame)
        }
      } catch (error: unknown) {
        if (!controller.signal.aborted) {
          console.warn('[avenlo-memory] ambient overview unavailable:', error instanceof Error ? error.message : String(error))
        }
      }
    })()
    return () => { controller.abort() }
  }, [active, watchAmbient, ambientOverview])
  useEffect(() => {
    if (!active) return
    const refreshDay = () => {
      const today = localDay()
      if (today === day) return
      setDay(today)
      setMonth(previous => previous === day.slice(0, 7) ? today.slice(0, 7) : previous)
    }
    refreshDay()
    const visible = () => { if (document.visibilityState !== 'hidden') refreshDay() }
    const midnight = new Date(); midnight.setHours(24, 0, 0, 20)
    const timer = window.setTimeout(refreshDay, Math.max(1, midnight.getTime() - Date.now()))
    window.addEventListener('focus', refreshDay); document.addEventListener('visibilitychange', visible)
    return () => { window.clearTimeout(timer); window.removeEventListener('focus', refreshDay); document.removeEventListener('visibilitychange', visible) }
  }, [day, active])

  const life = resource.value?.life
  const lifestyleDataMissing = active
    && resource.status === 'live'
    && (tab === 'body' ? resource.value?.body === undefined : resource.value?.life === undefined)
  const nowSummary = ambient && formatNowSummary(
    ambient,
    ambient.location ? t('lifeNowLocation', { location: ambient.location }) : undefined,
  )
  const displayedItems = ready && tab === 'schedule' && life?.today?.date === day ? life.today.items : []
  const currentInPlan = ambient && displayedItems.some(item =>
    item.start === ambient.start && item.end === ambient.end && item.activity === ambient.activity,
  )
  const showRhythm = displayedItems.length === 0 && (ambient?.timeline.length ?? 0) > 0
  const nowHour = new Date().getHours()
  const missingTodayDiary = life !== undefined && life.settings.diaryEnabled && !life.diary.some(item => item.date === day)
  const missingTomorrowPlan = life !== undefined && life.settings.dayplanEnabled && life.tomorrow?.date !== tomorrow
  const showLateDiary = missingTodayDiary && tab !== 'life'
  const showLatePlan = missingTomorrowPlan && tab !== 'schedule'
  const showLatePrompt = ready && nowHour >= 21 && (showLateDiary || showLatePlan)
  const latePromptSection = (showLatePrompt || lateNotice !== null) ? <>
    {showLatePrompt && <div className={css.actions} data-avenlo-late-prompt="">
      {showLateDiary && <>
        <span className={css.note}>{t('lifeLatePromptDiary')}</span>
        <Button size="sm" variant="outline" disabled={!hasGenerate || lateBusy}
          onClick={handleLateDiaryClick}>
          {t('lifeLateGenerateDiary')}
        </Button>
      </>}
      {showLatePlan && <>
        <span className={css.note}>{t('lifeLatePromptPlan')}</span>
        <Button size="sm" variant="outline" disabled={!hasGenerate || lateBusy}
          onClick={handleLatePlanClick}>
          {t('lifeLateGeneratePlan')}
        </Button>
      </>}
    </div>}
    {lateNotice !== null && <p className={css.note} role={lateNotice.kind === 'error' ? 'alert' : 'status'}>{lateNotice.text}</p>}
  </> : null

  return <>
    <SegmentedControl id={tabId} label={t('lifeSubNavigation')} className={css.lifeTabs} value={tab} onChange={setTab} options={[
      { value: 'life', label: t('lifeDiaryReview') },
      { value: 'schedule', label: t('lifeRoutine') },
      { value: 'body', label: t('lifeBodyNow') },
      ...(onOpenQq === undefined ? [{ value: 'qq' as const, label: t('lifeQqCompanion') }] : []),
    ]} />
    {tab !== 'qq' && <>
      {ambient !== undefined && !currentInPlan ? <section className={css.nowStrip} aria-label={t('lifeNowTitle')}>
        <div className={css.nowHeader}>
          <strong>{t('lifeNowAt', { activity: ambient.activity })}</strong>
          <div className={css.nowHeaderMeta}>
            <span className={css.nowTimePill}>{ambient.start}–{ambient.end}</span>
            {showRhythm && (
              <button
                type="button"
                className={css.nowRhythmToggle}
                aria-expanded={timelineOpen}
                onClick={() => { setTimelineOpen(open => !open) }}
              >
                <span>{t(timelineOpen ? 'lifeNowRhythmHide' : 'lifeNowRhythmShow')}</span>
                <span className={css.nowRhythmChevron} aria-hidden="true">{timelineOpen ? '▴' : '▾'}</span>
              </button>
            )}
          </div>
        </div>
        {nowSummary && <p className={css.nowSummary}>{nowSummary}</p>}
        {timelineOpen && showRhythm && <div className={css.nowTimeline}>
          <div className={css.nowTimelineHeading}>{t('lifeNowRhythmHeading')}</div>
          {withOccurrenceKeys(
            ambient.timeline,
            item => JSON.stringify([item.start, item.end, item.kind, item.title]),
          ).map(({ item, key }) => (
            <div
              key={key}
              className={css.timelineRow}
              data-active={item.active ? 'true' : 'false'}
            >
              <span className={css.timelineTime}>{item.start}–{item.end}</span>
              <span className={css.timelineTitle}>{item.title}</span>
              {item.active && <span className={css.nowBadge}>{t('lifeNowMarker')}</span>}
            </div>
          ))}
        </div>}
        {latePromptSection}
      </section> : latePromptSection !== null ? <section className={css.nowStrip} aria-label={t('lifeNowTitle')}>
        {latePromptSection}
      </section> : null}
    </>}
    <div role="tabpanel" id={`${tabId}-${tab}-panel`} aria-labelledby={`${tabId}-${tab}`}>
      {tab !== 'qq' && lifestyleDataMissing && (
        <section className={css.nowStrip} aria-label={t('lifePersonaMissingTitle')} data-avenlo-lifestyle-empty="">
          <strong>{t('lifePersonaMissingTitle')}</strong>
          <p className={css.note}>{t('lifePersonaMissingDesc')}</p>
          <div className={css.actions}>
            <Button size="sm" variant="outline" onClick={handleOpenQqTab}>
              {t('lifeQqCompanion')}
            </Button>
          </div>
        </section>
      )}
      <LifestylePanels
        active={active}
        tab={tab}
        life={resource.value?.life}
        body={resource.value?.body}
        {...milestones === undefined ? {} : { milestones }}
        currentDay={day}
        loading={resource.status === 'loading' || resource.status === 'none'}
        error={error}
        t={t}
        {...locale === undefined ? {} : { locale }}
        ready={ready}
        canGenerate={hasGenerate}
        {...actionSessionId === undefined ? {} : { actionSessionId }}
        {...availableSessions === undefined ? {} : { sessionOptions: availableSessions }}
        {...!hasGenerate ? {} : { onGenerate: handleGenerate }}
        {...configureAutoSchedule === undefined ? {} : { onConfigureAutoSchedule: handleConfigureAutoSchedule }}
        readDayPlan={handleReadDayPlan}
        onLife={handleLife}
        {...companionActions?.removeLifeHistory === undefined ? {} : { removeLifeHistory: companionActions.removeLifeHistory }}
        onBody={handleBody}
        onBodyAction={handleBodyAction}
        {...companionActions?.qqRemote === undefined ? {} : { qqRemote: companionActions.qqRemote }}
        {...companionActions?.qqPane === undefined ? {} : { qqPane: companionActions.qqPane }}
        onMonthChange={setMonth}
        onRefresh={handleRefresh}
      />
    </div>
  </>
}
