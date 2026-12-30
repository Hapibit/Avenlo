/** Shared inline micro-feedback bar for companion body quick interactions. */
import type React from 'react'
import type { BodyAction } from '@deepseek-ai/dsh-avenlo-companion/types'
import { formatSignedBodyDelta } from './body-action-outcome.ts'
import { stateLabels } from './lifestyle-helpers.ts'
import type { LifeKey } from './lifestyle-locales.ts'
import type { CompanionBodyActionOutcome } from './types.ts'
import css from './BodyActionFeedback.module.css'

/** Render state for {@link BodyActionFeedback}, supporting both structured outcomes and legacy `void` mocks. */
export type BodyActionFeedbackState =
  | { readonly kind: 'outcome'; readonly outcome: CompanionBodyActionOutcome }
  | { readonly kind: 'void'; readonly action: BodyAction }

const ACTION_LABELS: Readonly<Record<BodyAction, LifeKey>> = {
  comfort: 'lifeComfort',
  annoy: 'lifeAnnoy',
  calm: 'lifeCalm',
  reroll: 'lifeReroll',
  feed: 'lifeFeed',
  drink: 'lifeDrink',
  rest: 'lifeRest',
}

const VITAL_DELTA_LABELS: Readonly<Record<string, LifeKey>> = {
  satiety: 'lifeHunger',
  hydration: 'lifeThirst',
  sleepiness: 'lifeSleepiness',
}

/** Props accepted by {@link BodyActionFeedback}. */
export interface BodyActionFeedbackProps {
  readonly feedback: BodyActionFeedbackState | null
  readonly t: (key: LifeKey) => string
  readonly className?: string | undefined
  /** Omit a standalone post-action mood badge when an adjacent heading already renders the new mood. */
  readonly hideSingleMoodBadge?: boolean | undefined
}

/**
 * Render an accessible `aria-live="polite"` micro-feedback banner below body action buttons.
 * @param props - Latest interaction result or legacy void action, translator, and optional wrapper class.
 * @returns Polite live feedback element, or `null` when idle.
 */
export function BodyActionFeedback({
  feedback,
  t,
  className,
  hideSingleMoodBadge = false,
}: BodyActionFeedbackProps): React.JSX.Element | null {
  if (feedback === null) return null
  const rootClass = className === undefined ? css.root : `${css.root} ${className}`

  if (feedback.kind === 'void') {
    return (
      <div className={rootClass} aria-live="polite" aria-atomic="true" data-body-feedback="void">
        <p className={css.reaction}>{t(ACTION_LABELS[feedback.action])} · {t('lifeSaved')}</p>
      </div>
    )
  }

  const { outcome } = feedback
  const before = outcome.moodLabelBefore.trim()
  const after = outcome.moodLabelAfter.trim()
  const hasTransition = before.length > 0 && after.length > 0 && before !== after
  const moodTransition = hasTransition
    ? `${before} → ${after}`
    : after.length > 0 && !hideSingleMoodBadge
      ? after
      : ''
  const reactionText = outcome.reactionLine.trim() || t('lifeSaved')
  const hasCapsules = outcome.deltas.length > 0 || outcome.intimacyDelta !== 0 || outcome.saturated

  return (
    <div className={rootClass} aria-live="polite" aria-atomic="true" data-body-feedback={outcome.action}>
      <div className={css.headline}>
        {moodTransition.length > 0 && <span className={css.moodBadge}>{moodTransition}</span>}
        <p className={css.reaction}>{reactionText}</p>
      </div>
      {hasCapsules && (
        <div className={css.deltaRow}>
          {outcome.deltas.map((item) => {
            const vitalLabelKey = VITAL_DELTA_LABELS[item.key]
            const labelKey = vitalLabelKey ?? stateLabels[item.key]
            const displayLabel = labelKey === undefined ? item.label : t(labelKey)
            const formattedDelta = vitalLabelKey !== undefined
              ? `${formatSignedBodyDelta(item.delta)}%`
              : formatSignedBodyDelta(item.delta)
            return (
              <span
                key={item.key}
                className={css.deltaPill}
                data-sign={item.delta > 0 ? 'up' : item.delta < 0 ? 'down' : 'flat'}
              >
                {displayLabel} {formattedDelta}
              </span>
            )
          })}
          {outcome.intimacyDelta !== 0 && (
            <span
              className={css.deltaPill}
              data-sign={outcome.intimacyDelta > 0 ? 'up' : 'down'}
            >
              {t('lifeIntimacy')} {formatSignedBodyDelta(outcome.intimacyDelta)}
            </span>
          )}
          {outcome.saturated && (
            <span className={css.saturatedPill}>{t('lifeBodyActionSaturated')}</span>
          )}
        </div>
      )}
    </div>
  )
}
