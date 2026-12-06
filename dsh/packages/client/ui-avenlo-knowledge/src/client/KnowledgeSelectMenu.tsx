/** Design-system portaled dropdown select built on DSH `Menu` primitive for knowledge settings. */
import type * as React from 'react'
import { useId, useState } from 'react'
import { IconChevronDownOutlineRegular, Menu, type MenuItem } from '@deepseek-ai/dsh-client-ui-primitives'
import css from './KnowledgeSettingsPage.module.css'

/** One selectable option rendered inside {@link KnowledgeSelectMenu}. */
export interface KnowledgeSelectOption<Value extends string = string> {
  /** Machine value emitted when this option is selected. */
  readonly value: Value
  /** Localized display text shown in both the trigger and menu row. */
  readonly label: string
  /** Whether the option cannot currently be selected. */
  readonly disabled?: boolean
}

/** Props for {@link KnowledgeSelectMenu}. */
export interface KnowledgeSelectMenuProps<Value extends string = string> {
  /** DOM element id applied to the interactive trigger button. */
  readonly id?: string
  /** Localized visible field label displayed above the trigger. */
  readonly label: string
  /** Currently selected option value. */
  readonly value: Value
  /** Ordered list of selectable options. */
  readonly options: readonly KnowledgeSelectOption<Value>[]
  /** Disables interaction when settings cannot currently be edited. */
  readonly disabled?: boolean
  /** Callback invoked with the newly chosen option value. */
  readonly onChange: (next: Value) => void
}

/**
 * Render an accessible 32px DSH `Menu` dropdown field matching native settings geometry.
 * @param props - Field label, controlled value, option list, disabled state, and change handler.
 * @returns Labeled dropdown trigger with a portaled selection menu.
 */
export function KnowledgeSelectMenu<Value extends string = string>({
  id,
  label,
  value,
  options,
  disabled = false,
  onChange,
}: KnowledgeSelectMenuProps<Value>): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const labelId = useId()
  const fallbackId = useId()
  const buttonId = id ?? fallbackId
  const activeOption = options.find(item => item.value === value) ?? options[0]

  const items: MenuItem[] = options.map(option => ({
    id: option.value,
    label: option.label,
    ...(option.disabled === true ? { disabled: true } : {}),
  }))

  return (
    <div className={css.field}>
      <span id={labelId} className={css.fieldLabel}>{label}</span>
      <Menu
        open={open && !disabled}
        portal
        minWidthFromAnchor
        selection="check"
        selectedId={value}
        items={items}
        className={css.selectMenuWrap}
        onClose={() => { setOpen(false) }}
        onSelect={(selected) => {
          setOpen(false)
          onChange(selected as Value)
        }}
        anchor={(
          <button
            id={buttonId}
            type="button"
            className={css.selectMenuTrigger}
            aria-labelledby={labelId}
            aria-haspopup="menu"
            aria-expanded={open && !disabled}
            data-selected-value={value}
            disabled={disabled}
            onClick={() => { if (!disabled) setOpen(prev => !prev) }}
          >
            <span className={css.selectMenuValue}>{activeOption?.label ?? value}</span>
            <IconChevronDownOutlineRegular size={14} className={css.selectMenuChevron} aria-hidden="true" />
          </button>
        )}
      />
    </div>
  )
}
