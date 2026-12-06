import { FishLogo } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SidebarBrandMarkOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'
import { brandCopy } from './locales.ts'

/**
 * Render the official mark with the presentation requested by its host surface.
 * @param props - Host-supplied mark presentation.
 * @returns the official Avenlo geometric mark.
 */
export function OfficialBrandMark({ size }: SidebarBrandMarkOwnerProps) {
  return <FishLogo size={size} />
}

/**
 * Render the official Avenlo wordmark aligned with the Codex light workbench typography.
 * @returns the compact Avenlo brand wordmark.
 */
export function OfficialBrandName() {
  return (
    <span
      style={{
        fontSize: '16px',
        fontWeight: 600,
        lineHeight: '22px',
        letterSpacing: '-0.01em',
      }}
    >
      {brandCopy('brand.name')}
    </span>
  )
}
