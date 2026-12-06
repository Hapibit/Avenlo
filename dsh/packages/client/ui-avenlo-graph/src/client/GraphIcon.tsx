/** Sidebar and header entry glyph for the graph panel; inherits currentColor. */
import type * as React from 'react'

export function GraphIcon({ size }: { size: number }): React.JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" aria-hidden="true" focusable="false">
      <rect
        x="7"
        y="2.75"
        width="6"
        height="4.25"
        rx="1.4"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <path
        d="M10 7V10.25M5.25 13V11.5C5.25 10.81 5.81 10.25 6.5 10.25H13.5C14.19 10.25 14.75 10.81 14.75 11.5V13"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <rect
        x="2.5"
        y="13"
        width="5.5"
        height="4.25"
        rx="1.4"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <rect
        x="12"
        y="13"
        width="5.5"
        height="4.25"
        rx="1.4"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
    </svg>
  )
}
