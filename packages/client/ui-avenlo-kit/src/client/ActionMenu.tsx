/** Anchored overflow/action menu built on {@link Menu} and {@link Button}. */
import { useCallback, useState, type ReactElement, type ReactNode } from 'react'
import clsx from 'clsx'
import {
  Button,
  IconChevronDownOutlineRegular,
  Menu,
  type ButtonVariant,
  type MenuItem,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import css from './ActionMenu.module.css'

/** One action entry rendered inside {@link ActionMenu}. */
export interface ActionMenuItem {
  /** Unique identifier for the action row. */
  readonly id: string
  /** Localized action label. */
  readonly label: string
  /** Optional leading icon rendered beside the action label. */
  readonly icon?: ReactNode
  /** Whether this individual action is disabled. */
  readonly disabled?: boolean | undefined
  /** Whether to apply destructive styling to the action row. */
  readonly danger?: boolean | undefined
  /** Callback invoked when the user activates this action. */
  readonly run: () => void
}

/** Props for {@link ActionMenu}. */
export interface ActionMenuProps {
  /** Visible content rendered inside the trigger button. */
  readonly label: ReactNode
  /** Optional accessible name applied to the trigger via `aria-label`. */
  readonly ariaLabel?: string | undefined
  /** Disables the trigger button and closes any open menu immediately. */
  readonly disabled?: boolean | undefined
  /** Ordered list of menu actions. */
  readonly actions: readonly ActionMenuItem[]
  /** Horizontal dropdown alignment relative to the trigger (default `'end'`). */
  readonly align?: 'start' | 'end' | undefined
  /** Trigger button visual variant (default `'ghost'`). */
  readonly variant?: ButtonVariant | undefined
  /** Trigger button size preset (`'md'` 34px default or `'sm'` 30px). */
  readonly size?: 'md' | 'sm' | undefined
  /** Whether to show a trailing chevron glyph in the trigger (default `true`). */
  readonly chevron?: boolean | undefined
  /** Render menu rows with compact density (default `false`). */
  readonly compact?: boolean | undefined
  /** Extra class applied to the outer {@link Menu} wrapper. */
  readonly className?: string | undefined
  /** Extra class applied to the trigger button. */
  readonly triggerClassName?: string | undefined
  /** Extra class applied to the portaled menu list card. */
  readonly listClassName?: string | undefined
}

/**
 * Render an accessible, portaled overflow/action dropdown backed by {@link Menu} and {@link Button}.
 * @param props - Trigger label, action list, alignment, button variant/size, chevron toggle, and disabled state.
 * @returns Anchored action menu button and conditional portaled menu list.
 */
export function ActionMenu(props: ActionMenuProps): ReactElement {
  const {
    label,
    ariaLabel,
    disabled = false,
    actions,
    align = 'end',
    variant = 'ghost',
    size = 'md',
    chevron = true,
    compact = false,
    className,
    triggerClassName,
    listClassName,
  } = props

  const [open, setOpen] = useState(false)
  const [wasDisabled, setWasDisabled] = useState(disabled)
  if (wasDisabled !== disabled) {
    setWasDisabled(disabled)
    if (disabled) setOpen(false)
  }

  const isExpanded = open && !disabled

  const items: MenuItem[] = actions.map(action => ({
    id: action.id,
    label: action.label,
    ...(action.icon !== undefined ? { icon: action.icon } : {}),
    ...(action.disabled === true ? { disabled: true } : {}),
    ...(action.danger === true ? { danger: true } : {}),
  }))

  const handleClose = useCallback(() => {
    setOpen(false)
  }, [])

  const handleSelect = useCallback((selectedId: string) => {
    setOpen(false)
    if (disabled) return
    const action = actions.find(item => item.id === selectedId)
    /* v8 ignore next -- Menu only selects enabled item ids derived from actions. */
    if (action === undefined) return
    action.run()
  }, [actions, disabled])

  const handleToggle = useCallback(() => {
    if (disabled) return
    setOpen(previous => !previous)
  }, [disabled])

  return (
    <Menu
      portal
      autoFocus
      align={align}
      compact={compact}
      selection="fill"
      open={isExpanded}
      items={items}
      className={className}
      listClassName={listClassName}
      onClose={handleClose}
      onSelect={handleSelect}
      anchor={(
        <Button
          variant={variant}
          size={size}
          disabled={disabled}
          aria-label={ariaLabel}
          aria-haspopup="menu"
          aria-expanded={isExpanded}
          className={clsx(css.trigger, variant === 'ghost' && css.ghostOpen, triggerClassName)}
          onClick={handleToggle}
        >
          {label}
          {chevron && <IconChevronDownOutlineRegular size={14} className={css.chevron} aria-hidden="true" />}
        </Button>
      )}
    />
  )
}
