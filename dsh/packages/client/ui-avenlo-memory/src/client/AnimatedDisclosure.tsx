/** Smooth CSS-Grid disclosure panel replacing jarring native `<details>` snaps. */
import { useId, useState, type ReactNode } from 'react'
import css from './AnimatedDisclosure.module.css'

/** Props for {@link AnimatedDisclosure}. */
export interface AnimatedDisclosureProps {
  /** Trigger button label text. */
  label: string
  /** Optional muted secondary badge or state summary displayed beside the label. */
  summaryExtra?: ReactNode
  /** Controlled open state. */
  open?: boolean
  /** Initial uncontrolled open state (defaults to `false`). */
  defaultOpen?: boolean
  /** Called whenever the user clicks the trigger to toggle visibility. */
  onOpenChange?: (open: boolean) => void
  /** Optional wrapper class name. */
  className?: string
  /** Optional trigger button class name. */
  summaryClassName?: string
  /** Optional inner content container class name. */
  contentClassName?: string
  /** Collapsible panel contents. */
  children: ReactNode
}

/**
 * Accessible collapsible section using CSS Grid `0fr -> 1fr` and `transform` / `opacity` motion.
 * Keeps closed controls non-interactive via `visibility: hidden` after exit completes.
 * @param props - Controlled or uncontrolled open state, trigger copy, and collapsible body.
 * @returns Stateful disclosure region with smoothly animated chevron and height.
 */
export function AnimatedDisclosure({
  label,
  summaryExtra,
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  className,
  summaryClassName,
  contentClassName,
  children,
}: AnimatedDisclosureProps): React.JSX.Element {
  const panelId = useId()
  const isControlled = controlledOpen !== undefined
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen)
  const open = isControlled ? controlledOpen : uncontrolledOpen

  const toggle = (): void => {
    const next = !open
    if (!isControlled) setUncontrolledOpen(next)
    onOpenChange?.(next)
  }

  const rootClass = className === undefined ? css.root : `${css.root} ${className}`
  const triggerClass = summaryClassName === undefined ? css.trigger : `${css.trigger} ${summaryClassName}`
  const innerClass = contentClassName === undefined ? css.inner : `${css.inner} ${contentClassName}`

  return (
    <div className={rootClass} data-open={open ? 'true' : 'false'}>
      <button
        type="button"
        className={triggerClass}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={toggle}
      >
        <svg className={css.chevron} viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path
            d="M4.5 6L8 9.5L11.5 6"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
        <span className={css.label}>{label}</span>
        {summaryExtra !== undefined && <span className={css.extra}>{summaryExtra}</span>}
      </button>
      <div
        id={panelId}
        className={css.body}
        data-open={open ? 'true' : 'false'}
        aria-hidden={!open}
      >
        <div className={innerClass}>{children}</div>
      </div>
    </div>
  )
}
