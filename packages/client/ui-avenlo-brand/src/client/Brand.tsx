import type { HeroBrandMarkOwnerProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SidebarBrandMarkOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import css from './Brand.module.css'

/** Native viewBox of {@link AVENLO_BRAND_MARK_PATH} (width and height in user units). */
export const AVENLO_BRAND_MARK_VIEWBOX = { width: 23.16, height: 17.04 } as const

/** Self-contained Avenlo geometric star-mark SVG path data. */
export const AVENLO_BRAND_MARK_PATH = 'M10.18 1.82C10.76 0.80 12.40 0.80 12.98 1.82L20.38 14.77C20.80 15.50 20.27 16.36 19.42 16.36L18.22 16.36C17.62 16.36 17.08 16.02 16.80 15.49L12.14 6.40C11.88 5.90 11.28 5.90 11.02 6.40L6.36 15.49C6.08 16.02 5.54 16.36 4.94 16.36L3.74 16.36C2.89 16.36 2.36 15.50 2.78 14.77L10.18 1.82ZM11.58 9.20C11.96 11.08 12.90 12.02 14.78 12.40C12.90 12.78 11.96 13.72 11.58 15.60C11.20 13.72 10.26 12.78 8.38 12.40C10.26 12.02 11.20 11.08 11.58 9.20Z'

/** Props accepted by {@link AvenloBrandMark} across sidebar and hero mark slots. */
export type AvenloBrandMarkProps = SidebarBrandMarkOwnerProps & HeroBrandMarkOwnerProps & {
  /** Extra class for layout placement. */
  readonly className?: string | undefined
}

/**
 * Render the Avenlo geometric star-mark at the width requested by its host surface.
 * @param props - Host-supplied square edge size in pixels and optional class name.
 * @returns Decorative Avenlo mark SVG (`aria-hidden`).
 */
export function AvenloBrandMark({ size, className }: AvenloBrandMarkProps) {
  const classes = [css.mark, size >= 30 ? css.markHero : undefined, className].filter(Boolean).join(' ')
  return (
    <svg
      width={size}
      height={(size * AVENLO_BRAND_MARK_VIEWBOX.height) / AVENLO_BRAND_MARK_VIEWBOX.width}
      className={classes}
      viewBox={`0 0 ${AVENLO_BRAND_MARK_VIEWBOX.width} ${AVENLO_BRAND_MARK_VIEWBOX.height}`}
      fill="none"
      aria-hidden="true"
    >
      <path d={AVENLO_BRAND_MARK_PATH} fill="currentColor" />
    </svg>
  )
}

/** Props accepted by {@link AvenloBrandName}. */
export interface AvenloBrandNameProps {
  /** Height in pixels (default 24; width preserves the 106:24 wordmark ratio). */
  readonly size?: number | undefined
  /** Extra class for layout placement. */
  readonly className?: string | undefined
}

/**
 * Render the Avenlo geometric wordmark without the independently slotted star-mark.
 * @param props - Optional height in pixels and class name.
 * @returns Decorative Avenlo wordmark SVG (`aria-hidden`).
 */
export function AvenloBrandName({ size = 24, className }: AvenloBrandNameProps) {
  return (
    <svg
      width={(size * 106) / 24}
      height={size}
      className={className}
      viewBox="30 0 106 24"
      fill="none"
      aria-hidden="true"
    >
      {/* A */}
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M35.0 5.5H37.4L42.4 18.5H39.8L38.7 15.5H33.7L32.6 18.5H30.0L35.0 5.5ZM34.5 13.4H37.9L36.2 8.5L34.5 13.4Z"
        fill="currentColor"
      />
      {/* V */}
      <path
        d="M49.0 5.5H51.6L55.2 15.6L58.8 5.5H61.4L56.4 18.5H54.0L49.0 5.5Z"
        fill="currentColor"
      />
      {/* E */}
      <path
        d="M68.5 5.5H78.5V7.7H70.9V10.9H77.4V13.0H70.9V16.3H78.5V18.5H68.5V5.5Z"
        fill="currentColor"
      />
      {/* N */}
      <path
        d="M86.0 5.5H88.3L95.2 14.6V5.5H97.6V18.5H95.3L88.4 9.4V18.5H86.0V5.5Z"
        fill="currentColor"
      />
      {/* L */}
      <path
        d="M105.5 5.5H107.9V16.3H115.2V18.5H105.5V5.5Z"
        fill="currentColor"
      />
      {/* O */}
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M128.6 5.3C132.6 5.3 135.4 8.1 135.4 12.0C135.4 15.9 132.6 18.7 128.6 18.7C124.6 18.7 121.8 15.9 121.8 12.0C121.8 8.1 124.6 5.3 128.6 5.3ZM128.6 7.6C126.0 7.6 124.3 9.4 124.3 12.0C124.3 14.6 126.0 16.4 128.6 16.4C131.2 16.4 132.9 14.6 132.9 12.0C132.9 9.4 131.2 7.6 128.6 7.6Z"
        fill="currentColor"
      />
    </svg>
  )
}

/** Props accepted by {@link AvenloHeroHeadline} in `conversation.hero.headline`. */
export type AvenloHeroHeadlineProps = PropsLocale<'avenlo.brand'>

/**
 * Render the localized Avenlo blank-home headline replacing the default tagline.
 * @param props - Slot-injected translator for the `avenlo.brand` namespace.
 * @returns Headline text span inheriting the hero title typography.
 */
export function AvenloHeroHeadline({ t }: AvenloHeroHeadlineProps) {
  return <span>{t('hero.headline')}</span>
}
