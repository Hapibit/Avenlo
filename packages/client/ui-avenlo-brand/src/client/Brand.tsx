import type { HeroBrandMarkOwnerProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SidebarBrandMarkOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'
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

/** Native viewBox of the pre-0.4 sidebar fish mark. */
export const LEGACY_SIDEBAR_MARK_VIEWBOX = { width: 23.16, height: 17.04 } as const

/** Pre-0.4 Avenlo sidebar mark path, restored so the in-app brand matches the pre-0.4 visual baseline. */
export const LEGACY_SIDEBAR_MARK_PATH = 'M22.9168 1.43018C22.6713 1.31018 22.5658 1.53918 22.4223 1.65519C22.3733 1.69269 22.3318 1.74169 22.2903 1.78669C21.9317 2.1697 21.5127 2.42121 20.9657 2.39121C20.1657 2.34621 19.4827 2.59771 18.8787 3.20973C18.7502 2.45521 18.3236 2.0047 17.6746 1.71569C17.3351 1.56568 16.9916 1.41518 16.7536 1.08867C16.5876 0.856163 16.5421 0.597155 16.4591 0.341647C16.4061 0.187643 16.3536 0.0301382 16.1761 0.00363739C15.9836 -0.0263635 15.9081 0.135141 15.8326 0.270145C15.5306 0.822162 15.4136 1.43018 15.4251 2.0462C15.4516 3.43174 16.0366 4.53527 17.1991 5.3203C17.3311 5.4103 17.3651 5.5003 17.3236 5.63181C17.2441 5.90231 17.1501 6.16482 17.0671 6.43533C17.0141 6.60784 16.9351 6.64584 16.7501 6.57033C16.1121 6.30383 15.5611 5.90931 15.074 5.4328C14.2475 4.63328 13.5 3.75075 12.568 3.05973C12.349 2.89822 12.13 2.74822 11.9034 2.60522C10.9524 1.68169 12.028 0.923165 12.277 0.833162C12.5375 0.739159 12.3675 0.41615 11.5259 0.42015C10.6844 0.42365 9.91439 0.705658 8.93286 1.08117C8.78935 1.13767 8.63835 1.17867 8.48384 1.21267C7.59332 1.04367 6.66829 1.00617 5.70226 1.11517C3.88321 1.31768 2.43016 2.1777 1.36213 3.64575C0.0790928 5.4103 -0.222916 7.41536 0.146595 9.50642C0.535106 11.7105 1.66014 13.535 3.38869 14.9616C5.18125 16.4406 7.24581 17.1657 9.60138 17.0266C11.0319 16.9441 12.6245 16.7526 14.421 15.2321C14.874 15.4576 15.3496 15.5476 16.1381 15.6151C16.7456 15.6716 17.3306 15.5851 17.7836 15.4911C18.4931 15.3411 18.4441 14.6841 18.1876 14.5636C16.1081 13.595 16.5646 13.9891 16.1496 13.67C17.2061 12.42 18.8202 10.1979 19.3182 7.17235C19.3672 6.83834 19.4297 6.36783 19.4222 6.09732C19.4182 5.93231 19.4562 5.86831 19.6447 5.84931C20.1657 5.78931 20.6712 5.64681 21.1357 5.3913C22.4833 4.65528 23.0268 3.44624 23.1548 1.9972C23.1738 1.77569 23.1508 1.54668 22.9168 1.43018ZM11.1749 14.4736C9.15936 12.889 8.18184 12.3675 7.77832 12.39C7.40081 12.4125 7.46881 12.8445 7.55182 13.126C7.63882 13.404 7.75182 13.5955 7.91033 13.8396C8.01983 14.0011 8.09533 14.2411 7.80083 14.4216C7.15181 14.8231 6.02327 14.2866 5.97027 14.2601C4.65673 13.4865 3.5587 12.4655 2.78467 11.069C2.03715 9.72493 1.60314 8.28289 1.53164 6.74384C1.51264 6.37233 1.62214 6.24082 1.99215 6.17332C2.47916 6.08332 2.98118 6.06432 3.46769 6.13582C5.52476 6.43633 7.27581 7.35586 8.74385 8.8129C9.58188 9.64243 10.2159 10.634 10.8689 11.6025C11.5634 12.631 12.3105 13.611 13.262 14.4146C13.598 14.6961 13.866 14.9101 14.1225 15.0681C13.349 15.1546 12.058 15.1731 11.1749 14.4746L11.1749 14.4736ZM12.141 8.25988C12.141 8.09488 12.273 7.96338 12.439 7.96338C12.4765 7.96338 12.5105 7.97088 12.541 7.98188C12.5825 7.99688 12.6205 8.01938 12.6505 8.05338C12.7035 8.10588 12.7335 8.18088 12.7335 8.25988C12.7335 8.42489 12.6015 8.55639 12.4355 8.55639C12.2695 8.55639 12.141 8.42489 12.141 8.25988ZM15.1415 9.79893C14.949 9.87793 14.7565 9.94544 14.5715 9.95294C14.2845 9.96794 13.9715 9.85143 13.8015 9.70893C13.5375 9.48742 13.3485 9.36342 13.2695 8.97691C13.2355 8.8119 13.2545 8.55639 13.2845 8.40989C13.3525 8.09438 13.277 7.89187 13.0545 7.70787C12.8735 7.55786 12.643 7.51636 12.39 7.51636C12.2955 7.51636 12.209 7.47486 12.1445 7.44136C12.039 7.38886 11.9519 7.25735 12.035 7.09585C12.0615 7.04335 12.19 6.91584 12.22 6.89334C12.5635 6.69784 12.9595 6.76184 13.326 6.90834C13.6655 7.04735 13.9225 7.30236 14.292 7.66287C14.6695 8.09838 14.7375 8.21838 14.9525 8.54539C15.1225 8.8009 15.277 9.06341 15.3831 9.36392C15.4471 9.55142 15.3641 9.70493 15.1415 9.79893Z'

/** Props accepted by {@link LegacySidebarBrandMark}. */
export type LegacySidebarBrandMarkProps = SidebarBrandMarkOwnerProps & {
  /** Extra class for layout placement. */
  readonly className?: string | undefined
}

/** Language-invariant product wordmark shown beside the sidebar mark. */
const AVENLO_WORDMARK = 'Avenlo'

/**
 * Render the pre-0.4 fish-silhouette sidebar mark at the width requested by the sidebar header.
 * @param props - Host-supplied mark size and optional class name.
 * @returns Decorative brand mark SVG (`aria-hidden`).
 */
export function LegacySidebarBrandMark({ size, className }: LegacySidebarBrandMarkProps) {
  return (
    <svg
      width={size}
      height={(size * LEGACY_SIDEBAR_MARK_VIEWBOX.height) / LEGACY_SIDEBAR_MARK_VIEWBOX.width}
      className={className}
      viewBox={`0 0 ${LEGACY_SIDEBAR_MARK_VIEWBOX.width} ${LEGACY_SIDEBAR_MARK_VIEWBOX.height}`}
      fill="none"
      aria-hidden="true"
    >
      <path d={LEGACY_SIDEBAR_MARK_PATH} fill="currentColor" />
    </svg>
  )
}

/**
 * Render the pre-0.4 "Avenlo" wordmark text aligned with the sidebar brand row.
 * @returns Brand name text.
 */
export function LegacySidebarBrandName() {
  return (
    <span
      style={{
        fontSize: '16px',
        fontWeight: 600,
        lineHeight: '22px',
        letterSpacing: '-0.01em',
      }}
    >
      {AVENLO_WORDMARK}
    </span>
  )
}
