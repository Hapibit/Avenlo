import type React from 'react'

/** Shared decorative chevron icon overlay for native `<select>` controls in QQ panels. */
export function SelectChevron({ className }: { readonly className?: string | undefined }): React.JSX.Element {
  return (
    <svg
      className={className}
      width={12}
      height={12}
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3 4.5 6 7.5 9 4.5" />
    </svg>
  )
}
