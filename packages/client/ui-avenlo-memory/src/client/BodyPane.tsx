/** 搭子身体面板：展示当前身体状态、模拟身体设置、可选周期、更多状态折叠区与就地互动反馈。 */
import { useState, type CSSProperties } from 'react'
import { Button, Checkbox, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { BodyOverview, BodyUpdate } from '@deepseek-ai/dsh-avenlo-companion/types'
import { parseBodyActionOutcome } from './body-action-outcome.ts'
import { BodyActionFeedback, type BodyActionFeedbackState } from './BodyActionFeedback.tsx'
import { HomeCard, HomeField } from './HomeCard.tsx'
import { AnimatedDisclosure } from './AnimatedDisclosure.tsx'
import {
  emotionTone,
  metricTones,
  phaseKeys,
  physicalVitalTone,
  shiftMonth,
  stateLabels,
  stressTone,
  vitalReservePercent,
  type LifestylePanelsProps,
  type MeterTone,
  type Run,
  type Translate,
} from './lifestyle-helpers.ts'
import { Meter, NumberField, TextArea, TextField } from './LifestyleFields.tsx'
import css from './LifestylePanels.module.css'

function sanitizeLegacyBodyNote(note: string): string {
  return note.replace(/模拟周期/gu, '作息节律')
}

/**
 * 渲染搭子模拟身体与情绪状态面板，保留切页期间的未保存设置草稿。
 * @param props - 身体只读快照、本地化函数、禁用态、单飞队列及提交回调。
 * @returns 当前身体状态卡、身体设置卡与可选更多状态折叠卡，未加载完成时返回 `null`。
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
  const [intimacyDragging, setIntimacyDragging] = useState(false)
  const [bodyFeedback, setBodyFeedback] = useState<BodyActionFeedbackState | null>(null)
  if (!body) return null
  const config = { ...body.config, ...draft }
  const displayNote = sanitizeLegacyBodyNote(body.config.note)
  const simulationEnabled = body.config.enabled && body.moodEnabled !== false
  const edit = <K extends keyof BodyUpdate>(key: K, value: BodyUpdate[K]) => { setDraft(previous => ({ ...previous, [key]: value })) }
  const calendarOffset = new Date(`${body.month}-01T00:00:00Z`).getUTCDay()
  const detailMetricCount = body.neurotransmitters.length + body.state.length + (body.hormones ? 3 : 0)
  const cycleContent = <>
    <dl className={css.facts}><div><dt>{t('lifeToday')}</dt><dd>{body.day}</dd></div><div><dt>{t('lifeDay')}</dt><dd>{body.hormones?.day ?? '—'}</dd></div>
      <div><dt>{t('lifeIntimacy')}</dt><dd>{body.config.intimacy} / 400</dd></div><div><dt>{t('lifeDream')}</dt><dd>{t(body.dream ? 'lifeYes' : 'lifeNo')}</dd></div>
      <div><dt>{t('lifeNextPeriod')}</dt><dd>{body.forecast ? `${body.forecast.daysToNext} ${t('lifeDaysLater')}` : t('lifeNotSet')}</dd></div></dl>
    <div className={css.calendarHeader}><Button size="sm" variant="outline" disabled={!onMonthChange} aria-label={t('lifePreviousMonth')} onClick={() => { onMonthChange?.(shiftMonth(body.month, -1)) }}>{t('lifePreviousMonth')}</Button>
      <strong>{body.month}</strong><Button size="sm" variant="outline" disabled={!onMonthChange} aria-label={t('lifeNextMonth')} onClick={() => { onMonthChange?.(shiftMonth(body.month, 1)) }}>{t('lifeNextMonth')}</Button></div>
    <div className={css.calendar}>
      {(['lifeSunday', 'lifeMonday', 'lifeTuesday', 'lifeWednesday', 'lifeThursday', 'lifeFriday', 'lifeSaturday'] as const).map(key => <span key={key} className={css.weekday}>{t(key)}</span>)}
      {/* biome-ignore lint/suspicious/noArrayIndexKey: fixed leading weekday spacer cells have no domain ID. */}
      {Array.from({ length: calendarOffset }, (_, index) => <span key={`empty-${index}`} aria-hidden="true" />)}
      {body.calendar.map(cell => <span key={cell.date} className={css.calendarDay} data-phase={cell.phase ?? 'none'} data-predicted={cell.predicted} data-today={cell.date === body.day}
        title={[cell.date, cell.day === null ? '' : `${t('lifeDay')} ${cell.day}`, cell.phase ? t(phaseKeys[cell.phase]) : '', cell.predicted ? t('lifePredicted') : ''].filter(Boolean).join(' · ')}>{Number(cell.date.slice(-2))}</span>)}
    </div>
    <div className={css.legend}>{(Object.keys(phaseKeys) as (keyof typeof phaseKeys)[]).map(phase => <span key={phase}><i data-phase={phase} />{t(phaseKeys[phase])}</span>)}<span><i data-predicted="true" />{t('lifePredicted')}</span></div>
    <p className={css.note}>{t('lifeTodayOutline')}{body.forecast && <> {t('lifeNextStart')} {body.forecast.nextStart}</>}</p>
    <div className={css.fields}><TextField label={t('lifeCycleStart')} type="date" value={config.cycleStart} disabled={disabled} onChange={(value) => { edit('cycleStart', value) }} />
      <NumberField label={t('lifeCycleDays')} min={20} max={45} value={config.cycleDays} disabled={disabled} onChange={(value) => { edit('cycleDays', value) }} />
      <NumberField label={t('lifePeriodDays')} min={1} max={10} value={config.periodDays} disabled={disabled} onChange={(value) => { edit('periodDays', value) }} />
      <NumberField label={t('lifeCycleJitter')} min={-2} max={2} value={config.jitter} disabled={disabled} onChange={(value) => { edit('jitter', value) }} /></div>
    <div><h3>{t('lifeBodyFeelings')}</h3><p className={css.note}>{t('lifeFlow')}: {body.flow} · {t('lifePain')}: {body.pain}</p>
      <div className={css.chips}>{body.symptoms.length ? body.symptoms.map(symptom => <span key={symptom}>{symptom}</span>) : <span>{t('lifeSymptomsEmpty')}</span>}</div></div>
  </>
  const satietyPercent = vitalReservePercent(body.physical.hunger)
  const hydrationPercent = vitalReservePercent(body.physical.thirst)
  const vitalEnergyPercent = vitalReservePercent(body.physical.sleepiness)
  return <div className={css.stack}>
    {simulationEnabled && <HomeCard title={t('lifeBodyCardTitle')}>
      <div className={css.currentState}>
        <div className={css.emotionTags}>{(
          body.moodLabel === undefined
            ? body.emotionCandidates
            : [...new Set([body.moodLabel, ...body.emotionCandidates].map(item => item.trim()).filter(Boolean))].slice(0, 3)
        ).map(label => <Tag key={label} className={css.emotionTag} tone={emotionTone(label)}>{label}</Tag>)}</div>
        <div className={css.bodyMetaStrip}>
          <span className={css.statusPill} data-sleeping={body.physical.sleeping ? 'true' : 'false'}>
            <span className={css.statusDot} aria-hidden="true" />
            {body.day} · {t(body.physical.sleeping ? 'lifeSleeping' : 'lifeAwake')}
          </span>
          <span className={css.tempPill}>
            <span className={css.tempDot} aria-hidden="true" />
            <span>{t('lifeTemperature')}</span>
            <strong>{t('lifeTemperatureCelsius').replace('{value}', () => String(body.physical.coreTemp))}</strong>
          </span>
        </div>
      </div>
      {displayNote && <p className={css.stateNote}>{displayNote}</p>}
      <div className={css.bodyVitalsGrid}>
        <div className={css.vitalZone}>
          <h3>{t('lifeDerivedGroup')}</h3>
          {body.derived.map((metric) => {
            const label = stateLabels[metric.key]
            let tone: MeterTone | undefined
            let alert = false
            if (metric.key === 'energy') {
              tone = metric.value < 25 ? 'rose' : metric.value < 45 ? 'amber' : 'green'
              alert = metric.value < 25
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
            return <Meter key={metric.key} metricKey={metric.key} label={label === undefined ? metric.label : t(label)}
              value={metric.value} tone={tone} alert={alert} />
          })}
        </div>
        <div className={css.bodyRightCol}>
          <div className={css.vitalZone}>
            <h3>{t('lifePhysicalGroup')}</h3>
            <Meter metricKey="satiety" label={t('lifeHunger')} value={satietyPercent} tone={physicalVitalTone(satietyPercent)} alert={satietyPercent < 30} />
            <Meter metricKey="hydration" label={t('lifeThirst')} value={hydrationPercent} tone={physicalVitalTone(hydrationPercent)} alert={hydrationPercent < 30} />
            <Meter metricKey="vitalEnergy" label={t('lifeSleepiness')} value={vitalEnergyPercent} tone={physicalVitalTone(vitalEnergyPercent)} alert={vitalEnergyPercent < 30} />
          </div>
          <div className={`${css.vitalZone} ${css.bodyActionsZone}`}>
            <h3>{t('lifeBodyActions')}</h3>
            <fieldset className={css.bodyCareGrid} aria-label={t('lifeBodyActions')}>
              {([['comfort', 'lifeComfort'], ['annoy', 'lifeAnnoy'], ['calm', 'lifeCalm'], ['reroll', 'lifeReroll']] as const).map(([action, label]) => (
                <Button
                  key={action}
                  variant="outline"
                  className={css.careBtn}
                  data-action={action}
                  disabled={disabled}
                  onClick={() => {
                    run(async (signal) => {
                      const raw: unknown = await onBodyAction(action, signal)
                      if (signal.aborted) return
                      const outcome = parseBodyActionOutcome(raw)
                      setBodyFeedback(outcome === undefined ? { kind: 'void', action } : { kind: 'outcome', outcome })
                    })
                  }}
                >
                  {t(label)}
                </Button>
              ))}
            </fieldset>
          </div>
        </div>
      </div>
      <BodyActionFeedback feedback={bodyFeedback} t={t} className={css.bodyActionFeedback} />
    </HomeCard>}
    <HomeCard title={t('lifeBodySettings')}>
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
      <TextField label={t('lifeBodyNote')} value={draft.note ?? displayNote} disabled={disabled} maxLength={120} onChange={(value) => { edit('note', value) }} />
      <Checkbox label={t('lifeBodyEnabled')} checked={config.enabled} disabled={disabled} onChange={(value) => { edit('enabled', value) }} />
      <div className={css.groupDivider} aria-hidden="true" />
      <AnimatedDisclosure
        label={t('lifeMoreNotes')}
        open={notesOpen}
        onOpenChange={setNotesOpen}
        contentClassName={css.detailContent ?? ''}
      >
        <div className={css.fields}>
          <TextArea label={t('lifeAlwaysPrompt')} value={config.alwaysPrompt} disabled={disabled} maxLength={1500} onChange={(value) => { edit('alwaysPrompt', value) }} />
          <TextArea label={t('lifeExtraPrompt')} value={config.extraPrompt} disabled={disabled} maxLength={500} onChange={(value) => { edit('extraPrompt', value) }} />
        </div>
      </AnimatedDisclosure>
      <div className={css.groupDivider} aria-hidden="true" />
      <AnimatedDisclosure
        label={t('lifeCycleDetails')}
        summaryExtra={body.phase ? t(phaseKeys[body.phase]) : t('lifeNotSet')}
        open={cycleOpen}
        onOpenChange={setCycleOpen}
        contentClassName={css.detailContent ?? ''}
      >
        {cycleContent}
      </AnimatedDisclosure>
      <div className={css.actions}>
        <Button
          variant="primary"
          disabled={disabled || Object.keys(draft).length === 0}
          title={Object.keys(draft).length === 0 ? t('lifeModifyToSaveHint') : undefined}
          onClick={() => { run(signal => onBody(draft, signal), false, () => { setDraft({}) }) }}
        >
          {t('lifeSaveBody')}
        </Button>
      </div>
    </HomeCard>
    {simulationEnabled && <HomeCard title={t('lifeStateDetails')}>
      <AnimatedDisclosure
        label={t('lifeViewMetrics')}
        summaryExtra={String(detailMetricCount)}
        open={detailsOpen}
        onOpenChange={setDetailsOpen}
        contentClassName={css.detailContent ?? ''}
      >
        <div className={css.metricGrid}>
          <div><h3>{t('lifeNeuroGroup')}</h3>{body.neurotransmitters.map(metric => <Meter key={metric.key} metricKey={metric.key} label={metric.label} value={metric.value} tone={metricTones[metric.key]} />)}</div>
          <div className={css.rightMetricCol}>
            <div><h3>{t('lifeEmotionDetails')}</h3>{body.state.map(metric => <Meter key={metric.key} metricKey={metric.key} label={metric.label} value={metric.value} tone={metricTones[metric.key]} />)}</div>
            {body.hormones && <div className={css.hormoneGroup}>
              <h3>{t('lifeHormones')}</h3>
              <Meter label={t('lifeEstrogen')} value={body.hormones.estrogen} />
              <Meter label={t('lifeProgesterone')} value={body.hormones.progesterone} tone="amber" />
              <Meter label={t('lifeLh')} value={body.hormones.lh} tone="green" />
            </div>}
          </div>
        </div>
      </AnimatedDisclosure>
    </HomeCard>}
  </div>
}
