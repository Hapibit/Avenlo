import type React from 'react'
import css from './LiquidGlassSurface.module.css'

/** Layout, semantics and optional pinned actions for the memory popover. */
export interface LiquidGlassSurfaceProps {
  readonly className?: string | undefined
  readonly style?: React.CSSProperties | undefined
  readonly role?: React.AriaRole | undefined
  readonly tabIndex?: number | undefined
  readonly 'aria-label'?: string | undefined
  readonly panelRef?: React.MutableRefObject<HTMLElement | null> | undefined
  readonly position?: 'relative' | 'fixed' | undefined
  readonly cornerRadius?: number | undefined
  /** Legacy geometry option retained for callers. The solid surface has no lens. */
  readonly bezelPx?: number | undefined
  readonly footer?: React.ReactNode | undefined
  readonly children: React.ReactNode
}

/**
 * Render an opaque panel with independent content scrolling and a stationary footer.
 * @param props - Panel placement, accessible name, focus target and contents.
 * @returns The panel element.
 */
export function LiquidGlassSurface({
  className,
  style,
  role,
  tabIndex,
  'aria-label': ariaLabel,
  panelRef,
  position = 'relative',
  cornerRadius,
  footer,
  children,
}: LiquidGlassSurfaceProps): React.JSX.Element {
  return (
    <div
      ref={(node) => { if (panelRef !== undefined) panelRef.current = node }}
      role={role}
      tabIndex={tabIndex}
      aria-label={ariaLabel}
      data-avenlo-liquid-glass="solid"
      className={[css.surface, className].filter(Boolean).join(' ')}
      style={{ position, borderRadius: cornerRadius, ...style }}
    >
      <div className={css.innerScroll}>{children}</div>
      {footer !== undefined && footer !== null && <div className={css.pinnedFooter}>{footer}</div>}
    </div>
  )
}
