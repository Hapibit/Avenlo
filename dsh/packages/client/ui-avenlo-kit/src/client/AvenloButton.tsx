/** Avenlo-styled button wrapper backed by `--dsw-*` and `--avenlo-*` theme tokens. */
import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react'
import clsx from 'clsx'
import css from './AvenloButton.module.css'

/** Visual variant supported by {@link AvenloButton}. */
export type AvenloButtonVariant = 'primary' | 'ghost' | 'outline' | 'toolbar'

/** Props for {@link AvenloButton}. */
export type AvenloButtonProps = {
  /** Visual family (default `'ghost'`). */
  readonly variant?: AvenloButtonVariant | undefined
  /** Control height preset: `'md'` (34px) or `'sm'` (30px). */
  readonly size?: 'md' | 'sm' | undefined
  /** Optional leading 16px icon node. */
  readonly icon?: ReactNode
  readonly className?: string | undefined
  readonly children?: ReactNode
} & ButtonHTMLAttributes<HTMLButtonElement>

/**
 * Render an Avenlo-styled button without modifying upstream `ui-primitives`.
 * @param props - Variant, size, optional icon, and native button attributes.
 * @param ref - Forwarded native button ref for focus management and overlay anchoring.
 * @returns Native button element with Avenlo surface elevation and primary emphasis styling.
 */
export const AvenloButton = forwardRef<HTMLButtonElement, AvenloButtonProps>(function AvenloButton({
  variant = 'ghost', size = 'md', icon, className, children, type = 'button', ...rest
}, ref) {
  return (
    <button ref={ref} type={type} className={clsx(css.button, css[variant], css[size], className)} {...rest}>
      {icon != null && <span className={css.icon}>{icon}</span>}
      {children}
    </button>
  )
})
