/** Header badge and studio-shortcut parts shared by the companion capsule surfaces. */
import type React from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { NS } from './locales.ts'
import css from './CompanionCapsule.module.css'

/** Split pending counts behind the header badge: buffered cues plus drafts awaiting review. */
export interface CompanionPendingCounts {
  readonly cues: number
  readonly drafts: number
}

/**
 * Resolve the header badge tooltip, naming both cue and draft counts when their split matches the badge total.
 * @param t - Translator for the companion memory namespace.
 * @param totalBadge - Badge count rendered by the trigger.
 * @param breakdown - Optional cue and draft split behind the total.
 * @returns Localized tooltip for the badge.
 */
export function companionBadgeTitle(
  t: TranslateNS<typeof NS>,
  totalBadge: number,
  breakdown: CompanionPendingCounts | undefined,
): string {
  return breakdown !== undefined && totalBadge > 0
    && breakdown.cues + breakdown.drafts === totalBadge
    ? t('capsuleBadgeBreakdownAria', { cues: breakdown.cues, drafts: breakdown.drafts })
    : t('capsuleBadgeAria', { count: totalBadge })
}

/** Runtime slice that can route the studio shortcut directly. */
export interface CompanionStudioRoute {
  readonly openStudio?: (() => boolean) | undefined
}

/** Props for the deck's full-studio shortcut button. */
export interface CompanionStudioButtonProps {
  readonly t: TranslateNS<typeof NS>
  readonly runtime?: CompanionStudioRoute | undefined
  readonly onClosePopover?: (() => void) | undefined
  readonly onOpenStudioFallback?: (() => void) | undefined
}

/**
 * Render the deck's full-studio shortcut and close the popover when the runtime handles navigation.
 * @param props - Translator, runtime route, popover close callback, and fallback opener.
 * @returns Full-studio shortcut button.
 */
export function CompanionStudioButton({
  t,
  runtime,
  onClosePopover,
  onOpenStudioFallback,
}: CompanionStudioButtonProps): React.JSX.Element {
  const handleClick = (): void => {
    const navigated = runtime?.openStudio?.() ?? false
    if (navigated) {
      onClosePopover?.()
      return
    }
    onOpenStudioFallback?.()
  }
  return (
    <button
      type="button"
      className={css.studioBtn}
      title={t('capsuleOpenStudioHint')}
      onClick={handleClick}
    >
      {t('capsuleOpenStudio')}
    </button>
  )
}
