/** Adapted from dsh-dafeiyu-home@1.3.4 client.js MoodCard.bar (4682–4693)
 * and BodyTab.vBar/grouping (1039–1088). Copyright (c) 2026 xingzhu, MIT.
 * Display only: values come from the existing Avenlo Host owners.
 */
import type React from 'react'
import { Button, Checkbox, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { CompanionPageView } from './types.ts'
import type { NS } from './locales.ts'
import css from './MemoryEntry.module.css'
import settings from './CompanionSettings.module.css'
import insights from './CompanionPersonaInsights.module.css'
import { HomeCard } from './HomeCard.tsx'
import { detectLocaleFromCopy, tp } from './companion-persona-locales.ts'
import { energyTone, physicalVitalTone, vitalReservePercent, type MeterTone } from './lifestyle-helpers.ts'

type Translate = PropsLocale<typeof NS>['t']

function StateBar({ label, value, metric, tone }: { label: string; value: number; metric: string; tone?: MeterTone }): React.JSX.Element {
  const percent = Math.round(Math.max(0, Math.min(100, value * 100)))
  return <div className={css.stateRow} data-metric={metric} data-tone={metric === 'energy' ? energyTone(percent) : tone}>
    <span>{label}</span>
    <span className={css.stateTrack}>
      <meter
        className={css.srMeter}
        min={0}
        max={100}
        value={percent}
        aria-label={label}
        aria-valuenow={percent}
      />
      <span
        className={css.stateFill}
        style={{ transform: `scaleX(${percent / 100})` }}
        aria-hidden="true"
      />
    </span>
    <span className={css.stateNumber}>{percent}%</span>
  </div>
}

/**
 * Render the same settled global state in the page and conversation entry.
 * @param props - Existing Host snapshots, localized copy and an optional root-only growth action.
 * @returns Persona, independent mood and physiology, and the growth appendix.
 */
export function CompanionSummary({
  persona, current, t, ready = false, onGrowthEnabled, onEditPersona,
  hideGrowth = false, hidePersona = false, hidePosture = false,
  hideName = false, hideTelemetry = false, hideMood = false, hideVitals = false,
}: CompanionPageView & {
  t: Translate
  ready?: boolean
  onGrowthEnabled?: (enabled: boolean) => void
  onEditPersona?: () => void
  hideGrowth?: boolean
  hidePersona?: boolean
  hidePosture?: boolean
  hideName?: boolean
  hideTelemetry?: boolean
  hideMood?: boolean
  hideVitals?: boolean
}): React.JSX.Element {
  const vitals = current.vitals
  const locale = detectLocaleFromCopy(t('close'))
  const moodReason = current.moodEnabled !== false ? current.mood.reason.trim() : ''
  const postureLabel = current.posture?.label.trim() ?? ''
  const postureConstraints = current.posture?.constraints?.map(item => item.trim()).filter(Boolean) ?? []
  const showPageMoodReason = !hideTelemetry && hideMood && moodReason.length > 0
  const showPosture = !hidePosture && postureLabel.length > 0
  const playfulness = typeof persona.style.playfulness === 'number'
    ? persona.style.playfulness
    : persona.style.sass === 0 ? 15 : persona.style.sass === 2 ? 85 : 50
  const proactivity = typeof persona.style.proactivity === 'number' ? persona.style.proactivity : 50
  const band = playfulness < 33 ? 0 : playfulness < 67 ? 1 : 2
  const savedSilent: unknown = persona.silent
  const silent = typeof savedSilent === 'boolean' ? savedSilent : current.silent
  return <>
    {!hideTelemetry && (!hideMood || !hideVitals) && <div className={css.stateGroups}>
      {!hideMood && <HomeCard title={t('mood')} className={settings.summaryCard ?? ''} extra={<Tag tone="neutral">{current.moodEnabled === false ? t('off') : current.mood.label}</Tag>}>
        {current.moodEnabled !== false && <>
          {moodReason.length > 0 && <p className={settings.summaryText} data-mood-reason="true">{moodReason}</p>}
          {(['energy', 'warmth', 'calm'] as const).map(key => <StateBar key={key} label={t(key)} value={current.mood.current[key]} metric={key} />)}
        </>}
      </HomeCard>}
      {!hideVitals && <HomeCard title={t('vitals')} className={settings.summaryCard ?? ''}>
        {vitals === undefined ? <p>{t('vitalsUnavailable')}</p> : <>
          <div className={settings.vitalsLabel}><Tag tone="neutral">{vitals.label}</Tag></div>
          {([
            ['hunger', 'satiety'],
            ['thirst', 'hydration'],
            ['sleepiness', 'vitalEnergy'],
          ] as const).map(([key, metric]) => {
            const reserve = vitalReservePercent(vitals.current[key])
            return <StateBar key={key} label={t(key)} value={reserve / 100} metric={metric} tone={physicalVitalTone(reserve)} />
          })}
        </>}
      </HomeCard>}
    </div>}
    {(showPageMoodReason || showPosture) && (
      <section
        className={insights.statusNoteCard}
        aria-label={showPosture ? t('posture') : tp(locale, 'summaryMoodReasonHeading')}
        data-companion-status-notes="true"
      >
        {showPageMoodReason && (
          <div className={insights.statusNoteBlock} data-mood-reason="true">
            <div className={insights.statusNoteHead}>
              <span className={insights.statusNoteLabel}>{tp(locale, 'summaryMoodReasonHeading')}</span>
            </div>
            <p className={insights.statusNoteText}>{moodReason}</p>
          </div>
        )}
        {showPosture && (
          <div className={insights.statusNoteBlock} data-companion-posture="true">
            <div className={insights.statusNoteHead}>
              <span className={insights.statusNoteLabel}>{t('posture')}</span>
              <strong className={insights.statusNoteTag}>{postureLabel}</strong>
            </div>
            {postureConstraints.length > 0 && (
              <div className={insights.postureConstraints}>
                {postureConstraints.map(item => (
                  <span key={item} className={insights.postureConstraintItem}>{item}</span>
                ))}
              </div>
            )}
          </div>
        )}
      </section>
    )}
    {!hidePersona && <HomeCard title={t('persona')} className={settings.summaryCard ?? ''} extra={onEditPersona && <Button size="sm" variant="outline" disabled={!ready} onClick={onEditPersona}>{t('editPersona')}</Button>}>
      <div>{!hideName && <strong className={settings.summaryName}>{persona.name}</strong>}<p className={settings.summaryText}>{persona.description || t('descriptionEmpty')}</p></div>
      <dl className={settings.summaryValues} aria-label={t('style')}>
        <dt>{t('length')}</dt><dd>{t(persona.style.length)}</dd>
        <dt>{t('sass')}</dt><dd>{`${playfulness} · ${band === 0 ? t('styleGentle') : band === 1 ? t('normal') : t('styleSassy')}`}</dd>
        <dt>{t('proactivity')}</dt><dd>{String(proactivity)}</dd>
        <dt>{t('silentTitle')}</dt><dd>{t(silent ? 'on' : 'off')}</dd>
        <dt>{t('cute')}</dt><dd>{persona.style.cute === 0 ? t('styleCuteOff') : persona.style.cute === 1 ? t('styleSometimes') : persona.style.cute === 2 ? t('styleMore') : persona.style.cute}</dd>
        <dt>{t('action')}</dt><dd>{persona.style.action === 0 ? t('styleActionOff') : persona.style.action === 1 ? t('styleSometimes') : persona.style.action === 2 ? t('styleActionMore') : persona.style.action}</dd>
        <dt>{t('swearLevel')}</dt><dd>{t(persona.style.swearLevel === 'custom' ? 'customLevel' : persona.style.swearLevel)}</dd>
        <dt>{t('words')}</dt><dd>{persona.style.swearWords.join('、') || t('noWords')}</dd>
        <dt>{t('filler')}</dt><dd>{t(persona.style.filler ? 'on' : 'off')}</dd>
        <dt>{t('selfMock')}</dt><dd>{t(persona.style.selfMock ? 'on' : 'off')}</dd>
        <dt>{t('customStyle')}</dt><dd>{persona.style.custom || t('noWords')}</dd>
      </dl>
    </HomeCard>}
    {!hideGrowth && <HomeCard title={t('growth')} className={settings.summaryCard ?? ''}>
      {onGrowthEnabled === undefined ? <p>{t('growthToggle')} · {t(persona.growthEnabled ? 'on' : 'off')}</p>
        : <Checkbox label={t('growthToggle')} checked={persona.growthEnabled} disabled={!ready} onChange={onGrowthEnabled} />}
      {persona.growthEnabled && persona.growth.length > 0
        ? <ul className={settings.growthSummary}>{persona.growth.map(trait => <li key={trait.id}>{trait.text}</li>)}</ul>
        : <p className={settings.summaryText}>{t('growthEmpty')}</p>}
    </HomeCard>}
  </>
}
