/** Design-system dropdown select backed by DSH `SelectMenu` primitive (replaces raw browser `<select>`). */
import type * as React from 'react'
import { SelectMenu } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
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

/** Render an accessible, portaled DSH `SelectMenu` field matching `<Input>` 33px geometry. */
export function PetSelectMenu<Value extends string = string>({
  label,
  value,
  options,
  disabled = false,
  onChange,
}: PetSelectMenuProps<Value>): React.JSX.Element {
  return (
    <SelectMenu
      label={label}
      value={value}
      options={options}
      disabled={disabled}
      className={css.field}
      labelClassName={css.fieldLabel}
      triggerClassName={css.menuSelectTrigger}
      onChange={onChange}
    />
  )
}
