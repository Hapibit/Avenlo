/** Design-system dropdown select built on DSH `Menu` primitive (replaces raw browser `<select>`). */
import type * as React from 'react'
import { useId, useState } from 'react'
import { IconChevronDownOutlineRegular, Menu, type MenuItem } from '@deepseek-ai/dsh-client-ui-primitives'
import css from './PetPage.module.css'

export interface PetSelectOption<Value extends string = string> {
  value: Value
  label: string
  disabled?: boolean
}

export interface PetSelectMenuProps<Value extends string = string> {
  label: string
  value: Value
  options: readonly PetSelectOption<Value>[]
  disabled?: boolean
  onChange: (next: Value) => void
}

/** Render an accessible, portaled DSH `Menu` select field matching `<Input>` 33px geometry. */
export function PetSelectMenu<Value extends string = string>({
  label,
  value,
  options,
  disabled = false,
  onChange,
}: PetSelectMenuProps<Value>): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const labelId = useId()
  const buttonId = useId()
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
        className={css.menuAnchorWrap}
        onClose={() => { setOpen(false) }}
        onSelect={(selected) => {
          setOpen(false)
          onChange(selected as Value)
        }}
        anchor={(
          <button
            id={buttonId}
            type="button"
            className={css.menuSelectTrigger}
            aria-labelledby={labelId}
            aria-haspopup="menu"
            aria-expanded={open && !disabled}
            disabled={disabled}
            onClick={() => { if (!disabled) setOpen(prev => !prev) }}
          >
            <span className={css.menuSelectValue}>{activeOption?.label ?? ''}</span>
            <IconChevronDownOutlineRegular size={14} className={css.menuSelectChevron} />
          </button>
        )}
      />
    </div>
  )
}
