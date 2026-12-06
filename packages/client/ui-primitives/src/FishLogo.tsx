import type { IconProps } from './icons/props.ts'

/** Native viewBox of {@link FISH_LOGO_PATH} (width and height in user units). */
export const FISH_LOGO_VIEWBOX = { width: 23.16, height: 17.04 }

/** The Avenlo brand mark path data, exported for consumers that compose their own svg around the same geometry. */
export const FISH_LOGO_PATH = 'M10.18 1.82C10.76 0.80 12.40 0.80 12.98 1.82L20.38 14.77C20.80 15.50 20.27 16.36 19.42 16.36L18.22 16.36C17.62 16.36 17.08 16.02 16.80 15.49L12.14 6.40C11.88 5.90 11.28 5.90 11.02 6.40L6.36 15.49C6.08 16.02 5.54 16.36 4.94 16.36L3.74 16.36C2.89 16.36 2.36 15.50 2.78 14.77L10.18 1.82ZM11.58 9.20C11.96 11.08 12.90 12.02 14.78 12.40C12.90 12.78 11.96 13.72 11.58 15.60C11.20 13.72 10.26 12.78 8.38 12.40C10.26 12.02 11.20 11.08 11.58 9.20Z'

/**
 * Render the Avenlo geometric brand mark.
 * @param props.size - width in px (default 24; height keeps the 23.16:17.04 ratio).
 * @param props.className - extra class for layout placement.
 * @returns the logo svg (aria-hidden; pair with the wordmark for accessibility).
 */
export function FishLogo({ size = 24, className }: IconProps) {
  return (
    <svg
      width={size}
      height={(size * FISH_LOGO_VIEWBOX.height) / FISH_LOGO_VIEWBOX.width}
      className={className}
      viewBox={`0 0 ${FISH_LOGO_VIEWBOX.width} ${FISH_LOGO_VIEWBOX.height}`}
      fill="none"
      aria-hidden="true"
    >
      <path d={FISH_LOGO_PATH} fill="currentColor" />
    </svg>
  )
}
