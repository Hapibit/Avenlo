/** Shared detail sections rendered inside the companion hero disclosures. */
import type React from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { NS } from './locales.ts'
import type { CompanionRelationshipMilestone } from './types.ts'
import css from './CompanionLifeHero.module.css'

/** Props for {@link HeroMilestonesSection}. */
export interface HeroMilestonesSectionProps {
  readonly milestones: readonly CompanionRelationshipMilestone[]
  readonly t: TranslateNS<typeof NS>
  readonly onOpenLife?: (() => void) | undefined
}

/**
 * Render the complete shared milestones list (achieved first, no silent truncation) with a
 * tabular achieved/total counter and direct jump to the Life view so Hero and Life stay aligned.
 * @param props - Relationship milestones, translator, and optional Life-view navigation callback.
 * @returns Milestone summary section or `null` when no milestones exist.
 */
export function HeroMilestonesSection({
  milestones,
  t,
  onOpenLife,
}: HeroMilestonesSectionProps): React.JSX.Element | null {
  if (milestones.length === 0) return null
  const achieved = milestones.filter(item => item.achieved)
  const pending = milestones.filter(item => !item.achieved)
  const ordered = [...achieved, ...pending]

  return (
    <div className={css.milestoneSection} data-avenlo-hero-milestones="">
      <div className={css.milestoneHeader}>
        <span className={css.milestoneHeading}>{t('heroMilestonesAria')}</span>
        <div className={css.milestoneHeaderMeta}>
          <span className={css.milestoneCount} data-avenlo-milestone-count="">
            {achieved.length} / {milestones.length}
          </span>
          {onOpenLife !== undefined && (
            <button
              type="button"
              className={css.milestoneLinkBtn}
              onClick={onOpenLife}
            >
              {t('heroViewLifestyle')}
            </button>
          )}
        </div>
      </div>
      <ul className={css.milestoneStrip} aria-label={t('heroMilestonesAria')}>
        {ordered.map(milestone => (
          <li
            key={milestone.id}
            className={css.milestoneChip}
            data-achieved={milestone.achieved ? 'true' : 'false'}
            title={milestone.detail}
          >
            {onOpenLife !== undefined ? (
              <button
                type="button"
                className={css.milestoneItemBtn}
                title={milestone.detail}
                onClick={onOpenLife}
              >
                <span className={css.milestoneMark} aria-hidden="true">
                  {milestone.achieved ? '✓' : null}
                </span>
                <span className={css.milestoneText}>{milestone.title}</span>
              </button>
            ) : (
              <>
                <span className={css.milestoneMark} aria-hidden="true">
                  {milestone.achieved ? '✓' : null}
                </span>
                <span className={css.milestoneText}>{milestone.title}</span>
              </>
            )}
          </li>
        ))}
      </ul>
    </div>
  )
}
