import type { IconProps } from './icons/props.ts'

/** Display options for the official Avenlo brand wordmark. */
export interface BrandWordmarkProps extends IconProps {
  /** Whether to include the leading geometric mark; defaults to true. */
  includeMark?: boolean | undefined
}

/**
 * Render the full Avenlo brand wordmark.
 * @param props.size - height in px (default 24; width follows the selected artwork).
 * @param props.className - extra class for layout placement.
 * @param props.includeMark - whether to include the leading geometric mark.
 * @returns the wordmark svg (aria-hidden decorative brand art).
 */
export function BrandWordmark({ size = 24, className, includeMark = true }: BrandWordmarkProps) {
  const width = includeMark ? 138 : 112
  return (
    <svg
      width={(size * width) / 24}
      height={size}
      className={className}
      viewBox={includeMark ? '0 0 138 24' : '26 0 112 24'}
      fill="none"
      aria-hidden="true"
    >
      {includeMark && (
        <path
          d="M10.18 5.30C10.76 4.28 12.40 4.28 12.98 5.30L20.38 18.25C20.80 18.98 20.27 19.84 19.42 19.84L18.22 19.84C17.62 19.84 17.08 19.50 16.80 18.97L12.14 9.88C11.88 9.38 11.28 9.38 11.02 9.88L6.36 18.97C6.08 19.50 5.54 19.84 4.94 19.84L3.74 19.84C2.89 19.84 2.36 18.98 2.78 18.25L10.18 5.30ZM11.58 12.68C11.96 14.56 12.90 15.50 14.78 15.88C12.90 16.26 11.96 17.20 11.58 19.08C11.20 17.20 10.26 16.26 8.38 15.88C10.26 15.50 11.20 14.56 11.58 12.68Z"
          fill="currentColor"
        />
      )}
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
