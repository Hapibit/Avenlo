/** Design-system dropdown select built on {@link Menu} and {@link Button}. */
import { useCallback, useId, useState, type ReactElement } from 'react'
import clsx from 'clsx'
import {
  Button,
  IconChevronDownOutlineRegular,
  Menu,
  type MenuItem,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import css from './SelectMenu.module.css'

/** One selectable option rendered inside {@link SelectMenu}. */
export interface SelectMenuOption<Value extends string = string> {
  /** Machine value emitted when this option is selected. */
  readonly value: Value
  /** Localized display text shown in both the trigger and the menu item. */
  readonly label: string
  /** Optional secondary description rendered under the option label in the menu list. */
  readonly description?: string | undefined
  /** Whether the option cannot currently be selected. */
  readonly disabled?: boolean | undefined
}

/** Size preset for the {@link SelectMenu} trigger button. */
export type SelectMenuSize = 'md' | 'sm'

/** Props for {@link SelectMenu}. */
export interface SelectMenuProps<Value extends string = string> {
  /** Optional DOM id assigned to the trigger button. */
  readonly id?: string | undefined
  /** Optional visible field label rendered above the trigger. */
  readonly label?: string | undefined
  /** Accessible name applied to the trigger button via `aria-label`. */
  readonly ariaLabel?: string | undefined
  /** External element id referenced by `aria-labelledby` on the trigger button. */
  readonly ariaLabelledBy?: string | undefined
  /** Currently selected option value. */
  readonly value: Value | undefined
  /** Ordered list of selectable options. */
  readonly options: readonly SelectMenuOption<Value>[]
  /** Callback invoked with the newly chosen option value. */
  readonly onChange: (next: Value) => void
  /** Fallback text displayed when no option matches `value`. */
  readonly placeholder?: string | undefined
  /** Disables interaction and immediately closes any open dropdown. */
  readonly disabled?: boolean | undefined
  /** Dropdown alignment against the trigger button (default `'start'`). */
  readonly align?: 'start' | 'end' | undefined
  /** Trigger height and typography preset (`'md'` 34px default or `'sm'` 30px). */
  readonly size?: SelectMenuSize | undefined
  /** Render the dropdown menu rows in compact density (default `false`). */
  readonly compact?: boolean | undefined
  /** Extra class applied to the outer field/menu root. */
  readonly className?: string | undefined
  /** Extra class applied to the visible field label above the trigger. */
  readonly labelClassName?: string | undefined
  /** Extra class applied to the trigger button. */
  readonly triggerClassName?: string | undefined
  /** Extra class applied to the portaled dropdown card. */
  readonly listClassName?: string | undefined
}

/**
 * Render an accessible, portaled dropdown select backed by {@link Menu} and {@link Button}.
 * @param props - Select options, controlled value, labeling, sizing, disabled state, and change handler.
 * @returns Triggered dropdown select element (with an optional field label above it).
 */
export function SelectMenu<Value extends string = string>(props: SelectMenuProps<Value>): ReactElement {
  const {
    id,
    label,
    ariaLabel,
    ariaLabelledBy,
    value,
    options,
    onChange,
    placeholder,
    disabled = false,
    align = 'start',
    size = 'md',
    compact = false,
    className,
    labelClassName,
    triggerClassName,
    listClassName,
  } = props

  const [open, setOpen] = useState(false)
  const [wasDisabled, setWasDisabled] = useState(disabled)
  if (wasDisabled !== disabled) {
    setWasDisabled(disabled)
    if (disabled) setOpen(false)
  }
  const labelId = useId()

  const activeOption = value === undefined ? undefined : options.find(item => item.value === value)
  const showPlaceholder = activeOption === undefined && placeholder !== undefined
  const displayText = activeOption?.label ?? placeholder ?? value ?? ''
  const isExpanded = open && !disabled

  const items: MenuItem[] = options.map(option => ({
    id: option.value,
    label: option.description !== undefined && option.description.length > 0
      ? (
        <span className={css.optionContent}>
          <span className={css.optionLabel}>{option.label}</span>
          <span className={css.optionDescription}>{option.description}</span>
        </span>
      )
      : option.label,
    ...(option.disabled === true ? { disabled: true } : {}),
  }))

  const resolvedLabelledBy = ariaLabelledBy ?? (ariaLabel === undefined && label !== undefined ? labelId : undefined)
  const resolvedAriaLabel = ariaLabelledBy === undefined ? ariaLabel : undefined

  const handleClose = useCallback(() => {
    setOpen(false)
  }, [])

  const handleSelect = useCallback((selected: string) => {
    setOpen(false)
    if (disabled) return
    onChange(selected as Value)
  }, [disabled, onChange])

  const handleToggle = useCallback(() => {
    if (disabled) return
    setOpen(previous => !previous)
  }, [disabled])

  const menu = (
    <Menu
      open={isExpanded}
      portal
      minWidthFromAnchor
      align={align}
      compact={compact}
      selection="check"
      selectedId={activeOption?.value}
      items={items}
      className={clsx(css.wrap, label === undefined && className)}
      listClassName={listClassName}
      onClose={handleClose}
      onSelect={handleSelect}
      anchor={(
        <Button
          id={id}
          variant="outline"
          size={size}
          disabled={disabled}
          className={clsx(css.trigger, triggerClassName)}
          aria-labelledby={resolvedLabelledBy}
          aria-label={resolvedAriaLabel}
          aria-haspopup="menu"
          aria-expanded={isExpanded}
          data-selected-value={value}
          data-placeholder={showPlaceholder ? 'true' : undefined}
          onClick={handleToggle}
        >
          <span className={clsx(css.value, showPlaceholder && css.placeholder)}>{displayText}</span>
          <IconChevronDownOutlineRegular size={14} className={css.chevron} aria-hidden="true" />
        </Button>
      )}
    />
  )

  if (label === undefined) return menu

  return (
    <div className={clsx(css.field, className)}>
      <span id={labelId} className={clsx(css.fieldLabel, labelClassName)}>{label}</span>
      {menu}
    </div>
  )
}
