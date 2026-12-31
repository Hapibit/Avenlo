/** Sidebar navigation glyph for the Study Workbench (1.3px open-book stroke matching ui-primitives). */
import type React from 'react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'

/**
 * Render the open-book academic icon for the left sidebar rail (`sidebar.panellist`).
 * @param props - Requested icon dimension supplied by `sidebar.panellist`.
 * @returns Decorative SVG glyph inheriting current ink color.
 */
export function StudyWorkbenchIcon({ size }: PropsRuntime<'sidebar.panellist'>): React.JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 18 18"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M9 4.5C7.6 3.55 5.4 3.25 2.75 3.65v9.8c2.65-.4 4.85-.1 6.25.85" />
      <path d="M9 4.5c1.4-.95 3.6-1.25 6.25-.85v9.8c-2.65-.4-4.85-.1-6.25.85" />
      <path d="M9 4.5v9.8" />
    </svg>
  )
}
