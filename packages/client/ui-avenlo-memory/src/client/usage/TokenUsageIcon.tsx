/** Sidebar navigation glyph for the Token Statistics & Heatmap workspace (1.3px stroke matching ui-primitives). */
import type React from 'react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'

/**
 * Render the 3x3 calendar-activity heatmap icon for the left sidebar rail.
 * @param props - Requested icon dimension supplied by `sidebar.panellist`.
 * @returns Decorative SVG glyph inheriting current ink color.
 */
export function TokenUsageIcon({ size }: PropsRuntime<'sidebar.panellist'>): React.JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 18 18"
      fill="none"
      aria-hidden="true"
    >
      <rect x="2.25" y="2.25" width="3.5" height="3.5" rx="0.9" stroke="currentColor" strokeWidth="1.25" opacity="0.45" />
      <rect x="7.25" y="2.25" width="3.5" height="3.5" rx="0.9" stroke="currentColor" strokeWidth="1.25" opacity="0.72" />
      <rect x="12.25" y="2.25" width="3.5" height="3.5" rx="0.9" fill="currentColor" opacity="0.88" />
      <rect x="2.25" y="7.25" width="3.5" height="3.5" rx="0.9" stroke="currentColor" strokeWidth="1.25" opacity="0.72" />
      <rect x="7.25" y="7.25" width="3.5" height="3.5" rx="0.9" fill="currentColor" opacity="0.62" />
      <rect x="12.25" y="7.25" width="3.5" height="3.5" rx="0.9" fill="currentColor" opacity="0.95" />
      <rect x="2.25" y="12.25" width="3.5" height="3.5" rx="0.9" fill="currentColor" opacity="0.52" />
      <rect x="7.25" y="12.25" width="3.5" height="3.5" rx="0.9" fill="currentColor" opacity="0.85" />
      <rect x="12.25" y="12.25" width="3.5" height="3.5" rx="0.9" stroke="currentColor" strokeWidth="1.25" opacity="0.45" />
    </svg>
  )
}
