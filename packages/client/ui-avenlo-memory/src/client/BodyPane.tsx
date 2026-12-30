/** 搭子身体面板：展示当前身心状态、相处互动统计、可选周期设置、高级提示折叠区与就地互动反馈。 */
import type React from 'react'
import { useCallback, useState, type CSSProperties } from 'react'
import { Button, Switch, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { BodyOverview, BodyUpdate, HomeBodyConfig } from '@deepseek-ai/dsh-avenlo-companion/types'
import { parseBodyActionOutcome } from './body-action-outcome.ts'
import { BodyActionFeedback, type BodyActionFeedbackState } from './BodyActionFeedback.tsx'
import { HomeCard, HomeField } from './HomeCard.tsx'
import { AnimatedDisclosure } from './AnimatedDisclosure.tsx'
import { detectLocaleFromCopy, tp, type PersonaUiLocale } from './companion-persona-locales.ts'
import {
  emotionTone,
  energyTone,
  metricTones,
  phaseKeys,
  shiftMonth,
  stateLabels,
  stressTone,
  vitalReservePercent,
  type LifestylePanelsProps,
  type MeterTone,
  type Run,
  type Translate,
} from './lifestyle-helpers.ts'
import { Meter, NumberField, TextArea, TextField, type MeterAlertLevel } from './LifestyleFields.tsx'
import bodyCss from './BodyPane.module.css'
import css from './LifestylePanels.module.css'
import homeCss from './MemoryEntry.module.css'
import insights from './CompanionPersonaInsights.module.css'

function positiveAlertLevel(value: number): MeterAlertLevel | undefined {
  if (!Number.isFinite(value) || value >= 20) return undefined
  return value < 10 ? 'error' : 'warn'
}

function stressAlertLevel(value: number): MeterAlertLevel | undefined {
  if (!Number.isFinite(value) || value < 70) return undefined
  return value >= 85 ? 'error' : 'warn'
}

function derivedAlertLevel(key: string, value: number): MeterAlertLevel | undefined {
  if (key === 'energy' || key === 'valence') return positiveAlertLevel(value)
  if (key === 'irritability' || key === 'loneliness') return stressAlertLevel(value)
  return undefined
}

const BUILTIN_DEFAULT_BODY_NOTE_RE =
  /^平时状态平稳[，,]精神和身体感受随休息[、,]活动与(?:作息节律|模拟周期)自然变化[。.]?$/u

function sanitizeLegacyBodyNote(note: string): string {
  return note.replace(/模拟周期/gu, '作息节律')
}

function isBuiltinDefaultBodyNote(note: string): boolean {
  return BUILTIN_DEFAULT_BODY_NOTE_RE.test(note.trim())
}

function formatLocalDate(timestampMs: number): string {
  const date = new Date(timestampMs)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function formatBodyInteractionStats(config: HomeBodyConfig, locale: PersonaUiLocale): readonly string[] {
  const parts: string[] = []
  if (typeof config.petCount === 'number' && Number.isFinite(config.petCount) && config.petCount >= 0) {
    parts.push(tp(locale, 'bodyStatPet', { count: Math.floor(config.petCount) }))
  }
  if (typeof config.sootheCount === 'number' && Number.isFinite(config.sootheCount) && config.sootheCount >= 0) {
    parts.push(tp(locale, 'bodyStatSoothe', { count: Math.floor(config.sootheCount) }))
  }
  if (typeof config.treatCount === 'number' && Number.isFinite(config.treatCount) && config.treatCount >= 0) {
    parts.push(tp(locale, 'bodyStatTreat', { count: Math.floor(config.treatCount) }))
  }
  if (typeof config.firstMetAt === 'number' && Number.isFinite(config.firstMetAt) && config.firstMetAt > 0) {
    parts.push(tp(locale, 'bodyStatFirstMet', { date: formatLocalDate(config.firstMetAt) }))
  }
  return parts
}

function buildEffectiveBodyDraft(draft: BodyUpdate, base: HomeBodyConfig, editableNote: string): BodyUpdate {
  const next: BodyUpdate = {}
  if (draft.enabled !== undefined && draft.enabled !== base.enabled) next.enabled = draft.enabled
  if (draft.cycleStart !== undefined && draft.cycleStart !== base.cycleStart) next.cycleStart = draft.cycleStart
  if (draft.cycleDays !== undefined && draft.cycleDays !== base.cycleDays) next.cycleDays = draft.cycleDays
  if (draft.periodDays !== undefined && draft.periodDays !== base.periodDays) next.periodDays = draft.periodDays
  if (draft.jitter !== undefined && draft.jitter !== base.jitter) next.jitter = draft.jitter
  if (draft.intimacy !== undefined && draft.intimacy !== base.intimacy) next.intimacy = draft.intimacy
  if (draft.note !== undefined && draft.note !== editableNote && draft.note !== base.note) {
    next.note = draft.note
  }
  if (draft.alwaysPrompt !== undefined && draft.alwaysPrompt !== base.alwaysPrompt) next.alwaysPrompt = draft.alwaysPrompt
  if (draft.extraPrompt !== undefined && draft.extraPrompt !== base.extraPrompt) next.extraPrompt = draft.extraPrompt
  return next
}

/**
 * 渲染搭子身心与情绪状态面板，保留切页期间的未保存设置草稿。
 * @param props - 身体只读快照、本地化函数、禁用态、单飞队列及提交回调。
 * @returns 当前身心状态卡、身体设置卡与可选更多状态折叠卡，未加载完成时返回 `null`。
 */
export function BodyPane({ body, t, disabled, run, onBody, onBodyAction, onMonthChange }: {
  body: BodyOverview | undefined
  t: Translate
  disabled: boolean
  run: Run
  onBody: LifestylePanelsProps['onBody']
  onBodyAction: LifestylePanelsProps['onBodyAction']
  onMonthChange: LifestylePanelsProps['onMonthChange']
}) {
  const [draft, setDraft] = useState<BodyUpdate>({})
  const [cycleOpen, setCycleOpen] = useState(false)
  const [notesOpen, setNotesOpen] = useState(false)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [careOpen, setCareOpen] = useState(true)
  const [intimacyDragging, setIntimacyDragging] = useState(false)
  const [bodyFeedback, setBodyFeedback] = useState<BodyActionFeedbackState | null>(null)
  const edit = useCallback(<K extends keyof BodyUpdate>(key: K, value: BodyUpdate[K]) => {
    setDraft(previous => ({ ...previous, [key]: value }))
  }, [])
  const handleCycleStartChange = useCallback((value: string) => { edit('cycleStart', value) }, [edit])
  const handleCycleDaysChange = useCallback((value: number) => { edit('cycleDays', value) }, [edit])
  const handlePeriodDaysChange = useCallback((value: number) => { edit('periodDays', value) }, [edit])
  const handleJitterChange = useCallback((value: number) => { edit('jitter', value) }, [edit])
  const handleNoteChange = useCallback((value: string) => { edit('note', value) }, [edit])
  const handleEnabledChange = useCallback((value: boolean) => { edit('enabled', value) }, [edit])
  const handleAlwaysPromptChange = useCallback((value: string) => { edit('alwaysPrompt', value) }, [edit])
  const handleExtraPromptChange = useCallback((value: string) => { edit('extraPrompt', value) }, [edit])
  const handlePrevMonth = useCallback(() => {
    if (body !== undefined) onMonthChange?.(shiftMonth(body.month, -1))
  }, [body, onMonthChange])
  const handleNextMonth = useCallback(() => {
    if (body !== undefined) onMonthChange?.(shiftMonth(body.month, 1))
  }, [body, onMonthChange])
  const handleBodyActionClick = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const action = event.currentTarget.dataset.bodyAction
    if (
      action !== 'comfort'
      && action !== 'annoy'
      && action !== 'calm'
      && action !== 'reroll'
      && action !== 'feed'
      && action !== 'drink'
      && action !== 'rest'
    ) return
    run(async (signal) => {
      const raw: unknown = await onBodyAction(action, signal)
      if (signal.aborted) return
      const outcome = parseBodyActionOutcome(raw)
      setBodyFeedback(outcome === undefined ? { kind: 'void', action } : { kind: 'outcome', outcome })
    })
  }, [onBodyAction, run])
  const handleDiscardDraft = useCallback(() => { setDraft({}) }, [])
  const displayNote = body ? sanitizeLegacyBodyNote(body.config.note) : ''
  const editableNote = isBuiltinDefaultBodyNote(displayNote) ? '' : displayNote
  const effectiveDraft = body ? buildEffectiveBodyDraft(draft, body.config, editableNote) : {}
  const handleSaveBody = useCallback(() => {
    run(signal => onBody(effectiveDraft, signal), false, () => { setDraft({}) })
  }, [effectiveDraft, onBody, run])
  if (!body) return null
  const locale = detectLocaleFromCopy(t('lifeCancel'))
  const config = { ...body.config, ...draft }
  const dirtyCount = Object.keys(effectiveDraft).length
  const isDirty = dirtyCount > 0
  const moodEnabled = body.moodEnabled !== false
  const hasCycleStart = body.config.cycleStart.trim().length > 0
  const interactionStats = formatBodyInteractionStats(body.config, locale)
  const calendarOffset = new Date(`${body.month}-01T00:00:00Z`).getUTCDay()
  const detailMetricCount = (moodEnabled ? body.neurotransmitters.length + body.state.length : 0) + (body.hormones ? 3 : 0)
  const cycleFields = <div className={css.fields}>
    <TextField label={t('lifeCycleStart')} type="date" value={config.cycleStart} disabled={disabled} onChange={handleCycleStartChange} />
    <NumberField label={t('lifeCycleDays')} min={20} max={45} value={config.cycleDays} disabled={disabled} onChange={handleCycleDaysChange} />
    <NumberField label={t('lifePeriodDays')} min={1} max={10} value={config.periodDays} disabled={disabled} onChange={handlePeriodDaysChange} />
    <NumberField label={t('lifeCycleJitter')} min={-2} max={2} value={config.jitter} disabled={disabled} onChange={handleJitterChange} />
  </div>
  const cycleContent = hasCycleStart ? <>
    <dl className={css.facts}><div><dt>{t('lifeToday')}</dt><dd>{body.day}</dd></div><div><dt>{t('lifeDay')}</dt><dd>{body.hormones?.day ?? '—'}</dd></div>
      <div><dt>{t('lifeIntimacy')}</dt><dd>{body.config.intimacy} / 400</dd></div><div><dt>{t('lifeDream')}</dt><dd>{t(body.dream ? 'lifeYes' : 'lifeNo')}</dd></div>
      <div><dt>{t('lifeNextPeriod')}</dt><dd>{body.forecast ? `${body.forecast.daysToNext} ${t('lifeDaysLater')}` : t('lifeNotSet')}</dd></div></dl>
    <div className={css.calendarHeader}><Button size="sm" variant="outline" disabled={!onMonthChange} aria-label={t('lifePreviousMonth')} onClick={handlePrevMonth}>{t('lifePreviousMonth')}</Button>
      <strong>{body.month}</strong><Button size="sm" variant="outline" disabled={!onMonthChange} aria-label={t('lifeNextMonth')} onClick={handleNextMonth}>{t('lifeNextMonth')}</Button></div>
    <div className={css.calendar}>
      {(['lifeSunday', 'lifeMonday', 'lifeTuesday', 'lifeWednesday', 'lifeThursday', 'lifeFriday', 'lifeSaturday'] as const).map(key => <span key={key} className={css.weekday}>{t(key)}</span>)}
      {Array.from({ length: calendarOffset }, (_, index) => <span key={`empty-${index}`} aria-hidden="true" />)}
      {body.calendar.map(cell => <span key={cell.date} className={css.calendarDay} data-phase={cell.phase ?? 'none'} data-predicted={cell.predicted} data-today={cell.date === body.day}
        title={[cell.date, cell.day === null ? '' : `${t('lifeDay')} ${cell.day}`, cell.phase ? t(phaseKeys[cell.phase]) : '', cell.predicted ? t('lifePredicted') : ''].filter(Boolean).join('　')}>{Number(cell.date.slice(-2))}</span>)}
    </div>
    <div className={css.legend}>{(Object.keys(phaseKeys) as (keyof typeof phaseKeys)[]).map(phase => <span key={phase}><i data-phase={phase} />{t(phaseKeys[phase])}</span>)}<span><i data-predicted="true" />{t('lifePredicted')}</span></div>
    <p className={css.note}>{t('lifeTodayOutline')}{body.forecast && <> {t('lifeNextStart')} {body.forecast.nextStart}</>}</p>
    {cycleFields}
    <div><h3>{t('lifeBodyFeelings')}</h3><p className={css.note}>{t('lifeFlow')}: {body.flow}　{t('lifePain')}: {body.pain}</p>
      <div className={css.chips}>{body.symptoms.length ? body.symptoms.map(symptom => <span key={symptom}>{symptom}</span>) : <span>{t('lifeSymptomsEmpty')}</span>}</div></div>
  </> : <>
    <div className={insights.cycleEmptyNotice} data-cycle-inactive="true">
      <p className={insights.cycleEmptyTitle}>{tp(locale, 'bodyCycleNotStartedBanner')}</p>
      <p className={insights.cycleEmptyHint}>{tp(locale, 'bodyCycleNotStartedHint')}</p>
    </div>
    {cycleFields}
  </>
  const satietyPercent = vitalReservePercent(body.physical.hunger)
  const hydrationPercent = vitalReservePercent(body.physical.thirst)
  const vitalEnergyPercent = vitalReservePercent(body.physical.sleepiness)
  const vitalMeterClass = `${bodyCss.meterRow ?? ''} ${bodyCss.vitalMeter ?? ''}`.trim()
  const bodyActionsPaused = !body.config.enabled
  return <div className={`${css.stack ?? ''} ${bodyCss.bodyRoot ?? ''}`.trim()}>
    <HomeCard title={t('lifeBodyCardTitle')}>
      <div className={css.currentState}>
        {moodEnabled && <div className={css.emotionTags}>{(
          body.moodLabel === undefined
            ? body.emotionCandidates
            : [...new Set([body.moodLabel, ...body.emotionCandidates].map(item => item.trim()).filter(Boolean))].slice(0, 3)
        ).map((label) => {
          const { tone, mood } = emotionTone(label)
          return <Tag key={label} className={css[mood]} tone={tone}>{label}</Tag>
        })}</div>}
        <div className={css.bodyMetaStrip}>
          <span className={css.statusPill} data-sleeping={body.physical.sleeping ? 'true' : 'false'}>
            <time dateTime={body.day}>{body.day}</time>
            {!body.physical.sleeping && t('lifeAwake')}
          </span>
          <span className={css.tempPill}>
            <span>{t('lifeTemperature')}</span>
            <strong>{t('lifeTemperatureCelsius').replace('{value}', () => String(body.physical.coreTemp))}</strong>
          </span>
        </div>
      </div>
      {displayNote && <p className={css.stateNote}>{displayNote}</p>}
      {bodyActionsPaused && <p className={insights.bodyPauseBanner}>{tp(locale, 'bodyCycleDisabledNotice')}</p>}
      {interactionStats.length > 0 && (
        <div className={insights.interactionStatsStrip} data-body-interaction-stats="true">
          <span className={insights.interactionStatsTitle}>{tp(locale, 'bodyInteractionStatsLabel')}</span>
          <span className={insights.interactionStatsItems}>
            {interactionStats.map(entry => <span key={entry}>{entry}</span>)}
          </span>
        </div>
      )}
      <div className={bodyCss.sectionZone}>
        <h3 className={bodyCss.sectionHeading}>{t('lifePhysicalGroup')}</h3>
        <div className={bodyCss.physicalVitalsGrid}>
          <Meter
            vital="satiety"
            label={t('lifeHunger')}
            value={satietyPercent}
            percent
            alertLevel={positiveAlertLevel(satietyPercent)}
            className={vitalMeterClass}
          />
          <Meter
            vital="hydration"
            label={t('lifeThirst')}
            value={hydrationPercent}
            percent
            alertLevel={positiveAlertLevel(hydrationPercent)}
            className={vitalMeterClass}
          />
          <Meter
            vital="energy"
            label={t('lifeSleepiness')}
            value={vitalEnergyPercent}
            percent
            alertLevel={positiveAlertLevel(vitalEnergyPercent)}
            className={vitalMeterClass}
          />
        </div>
        <fieldset className={`${css.bodyCareGrid ?? ''} ${bodyCss.vitalsCareRow ?? ''}`.trim()} aria-label={t('lifePhysicalGroup')}>
          {([['feed', 'lifeFeed'], ['drink', 'lifeDrink'], ['rest', 'lifeRest']] as const).map(([action, label]) => (
            <Button
              key={action}
              variant="outline"
              className={css.careBtn}
              disabled={disabled || bodyActionsPaused}
              title={bodyActionsPaused ? tp(locale, 'bodyActionsNeedEnabled') : undefined}
              data-body-action={action}
              onClick={handleBodyActionClick}
            >
              {t(label)}
            </Button>
          ))}
        </fieldset>
      </div>
      {moodEnabled && body.derived.length > 0 && (
        <div className={bodyCss.sectionZone}>
          <h3 className={bodyCss.sectionHeading}>{t('lifeDerivedGroup')}</h3>
          <div className={bodyCss.derivedGrid}>
            {body.derived.map((metric) => {
              const label = stateLabels[metric.key]
              let tone: MeterTone | undefined
              let alert = false
              if (metric.key === 'energy') {
                tone = energyTone(metric.value)
                alert = tone === 'rose'
              } else if (metric.key === 'irritability' || metric.key === 'loneliness') {
                tone = stressTone(metric.value)
                alert = metric.value > 70
              } else if (metric.key === 'valence' || metric.key === 'clinginess') {
                tone = 'pink'
              } else if (metric.key === 'dominance') {
                tone = 'violet'
              } else {
                tone = metricTones[metric.key]
              }
              return (
                <Meter
                  key={metric.key}
                  metricKey={metric.key}
                  label={label === undefined ? metric.label : t(label)}
                  value={metric.value}
                  tone={tone}
                  alert={alert}
                  alertLevel={derivedAlertLevel(metric.key, metric.value)}
                  className={bodyCss.meterRow}
                />
              )
            })}
          </div>
        </div>
      )}
      {moodEnabled && <div className={bodyCss.actionsZone}>
        <AnimatedDisclosure
          label={t('lifeBodyActions')}
          summaryClassName={bodyCss.disclosureTrigger ?? ''}
          open={careOpen}
          onOpenChange={setCareOpen}
          contentClassName={css.detailContent ?? ''}
        >
          <fieldset className={`${css.bodyCareGrid ?? ''} ${bodyCss.careGrid ?? ''}`.trim()} aria-label={t('lifeBodyActions')}>
            {([['comfort', 'lifeComfort'], ['annoy', 'lifeAnnoy'], ['calm', 'lifeCalm'], ['reroll', 'lifeReroll']] as const).map(([action, label]) => {
              const rerollNeedsCycle = action === 'reroll' && !hasCycleStart
              const actionDisabled = disabled || bodyActionsPaused || rerollNeedsCycle
              const actionTitle = bodyActionsPaused
                ? tp(locale, 'bodyActionsNeedEnabled')
                : rerollNeedsCycle
                  ? tp(locale, 'bodyRerollNeedsCycle')
                  : undefined
              return (
                <Button
                  key={action}
                  variant="outline"
                  className={css.careBtn}
                  disabled={actionDisabled}
                  title={actionTitle}
                  data-body-action={action}
                  onClick={handleBodyActionClick}
                >
                  {t(label)}
                </Button>
              )
            })}
          </fieldset>
        </AnimatedDisclosure>
      </div>}
      <BodyActionFeedback feedback={bodyFeedback} t={t} className={css.bodyActionFeedback} />
      {detailMetricCount > 0 && (
        <section className={bodyCss.detailsFooter} aria-label={t('lifeStateDetails')}>
          <AnimatedDisclosure
            label={t('lifeViewMetrics')}
            summaryClassName={bodyCss.detailsTrigger ?? ''}
            summaryExtra={String(detailMetricCount)}
            open={detailsOpen}
            onOpenChange={setDetailsOpen}
            contentClassName={bodyCss.detailsContent ?? ''}
          >
            <div className={bodyCss.detailsGrid}>
              {moodEnabled && body.neurotransmitters.length > 0 && (
                <div className={bodyCss.detailsCol}>
                  <div>
                    <h3 className={bodyCss.detailsGroupTitle}>{t('lifeNeuroGroup')}</h3>
                    {body.neurotransmitters.map(metric => (
                      <Meter
                        key={metric.key}
                        metricKey={metric.key}
                        label={metric.label}
                        value={metric.value}
                        tone={metricTones[metric.key]}
                        className={bodyCss.meterRow}
                      />
                    ))}
                  </div>
                </div>
              )}
              <div className={bodyCss.detailsCol}>
                {moodEnabled && body.state.length > 0 && (
                  <div>
                    <h3 className={bodyCss.detailsGroupTitle}>{t('lifeEmotionDetails')}</h3>
                    {body.state.map(metric => (
                      <Meter
                        key={metric.key}
                        metricKey={metric.key}
                        label={metric.label}
                        value={metric.value}
                        tone={metricTones[metric.key]}
                        className={bodyCss.meterRow}
                      />
                    ))}
                  </div>
                )}
                {body.hormones && (
                  <div className={bodyCss.hormoneSubGroup}>
                    <h3 className={bodyCss.detailsGroupTitle}>{t('lifeHormones')}</h3>
                    <Meter tone="pink" label={t('lifeEstrogen')} value={body.hormones.estrogen} className={bodyCss.meterRow} />
                    <Meter label={t('lifeProgesterone')} value={body.hormones.progesterone} tone="amber" className={bodyCss.meterRow} />
                    <Meter label={t('lifeLh')} value={body.hormones.lh} tone="green" className={bodyCss.meterRow} />
                  </div>
                )}
              </div>
            </div>
          </AnimatedDisclosure>
        </section>
      )}
    </HomeCard>
    <HomeCard
      title={t('lifeBodySettings')}
      extra={isDirty ? <span className={homeCss.unsavedMark} role="img" aria-label={t('lifeUnsavedChanges')} /> : undefined}
    >
      <div className={css.intimacyField} data-dragging={intimacyDragging ? 'true' : undefined}>
        <HomeField label={t('lifeIntimacy')}><input className={css.intimacyRange} type="range" aria-label={t('lifeIntimacy')} min={0} max={400} step={1} value={config.intimacy} disabled={disabled}
          style={{ '--intimacy-fill': `${config.intimacy / 4}%` } as CSSProperties}
          onPointerDown={() => { setIntimacyDragging(true) }}
          onPointerUp={() => { setIntimacyDragging(false) }}
          onPointerCancel={() => { setIntimacyDragging(false) }}
          onBlur={() => { setIntimacyDragging(false) }}
          onChange={(event) => { edit('intimacy', Number(event.currentTarget.value)) }} /></HomeField>
        <span className={css.intimacyValue} aria-hidden="true">{config.intimacy}</span>
      </div>
      <TextField
        label={t('lifeBodyNote')}
        placeholder={t('lifeBodyNotePlaceholder')}
        value={draft.note ?? editableNote}
        disabled={disabled}
        maxLength={120}
        onChange={handleNoteChange}
      />
      <div className={css.bodySwitchRow}>
        <span className={css.bodySwitchLabel}>{t('lifeBodyEnabled')}</span>
        <Switch label={t('lifeBodyEnabled')} checked={config.enabled} disabled={disabled} onChange={handleEnabledChange} />
      </div>
      <div className={css.groupDivider} aria-hidden="true" />
      <AnimatedDisclosure
        label={t('lifeMoreNotes')}
        summaryClassName={bodyCss.disclosureTrigger ?? ''}
        summaryExtra={tp(locale, 'bodyAdvancedPromptsExtra')}
        open={notesOpen}
        onOpenChange={setNotesOpen}
        contentClassName={css.detailContent ?? ''}
      >
        <div className={css.fields}>
          <TextArea label={t('lifeAlwaysPrompt')} value={config.alwaysPrompt} disabled={disabled} maxLength={1500} onChange={handleAlwaysPromptChange} />
          <div>
            <TextArea label={t('lifeExtraPrompt')} value={config.extraPrompt} disabled={disabled} maxLength={500} onChange={handleExtraPromptChange} />
            <small className={insights.fieldHintLine}>{tp(locale, 'bodyExtraPromptDailyHint')}</small>
          </div>
        </div>
      </AnimatedDisclosure>
      <div className={css.groupDivider} aria-hidden="true" />
      <AnimatedDisclosure
        label={t('lifeCycleDetails')}
        summaryClassName={bodyCss.disclosureTrigger ?? ''}
        summaryExtra={body.phase ? t(phaseKeys[body.phase]) : t('lifeNotSet')}
        open={cycleOpen}
        onOpenChange={setCycleOpen}
        contentClassName={css.detailContent ?? ''}
      >
        {cycleContent}
      </AnimatedDisclosure>
      <div className={insights.bodySaveBar} data-dirty={isDirty ? 'true' : 'false'}>
        <div className={insights.bodySaveActions}>
          {isDirty && (
            <Button
              variant="ghost"
              disabled={disabled}
              onClick={handleDiscardDraft}
            >
              {tp(locale, 'bodyDiscardChanges')}
            </Button>
          )}
          <Button
            variant="primary"
            disabled={disabled || !isDirty}
            title={!isDirty ? t('lifeModifyToSaveHint') : undefined}
            onClick={handleSaveBody}
          >
            {t('lifeSaveBody')}
          </Button>
        </div>
      </div>
    </HomeCard>
  </div>
}
