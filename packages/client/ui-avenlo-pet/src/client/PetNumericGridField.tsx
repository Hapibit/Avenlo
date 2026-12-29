/** Numeric grid field used by the pet settings sections. */
import { useCallback, type ChangeEvent } from 'react'
import { Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PetKey } from './locales.ts'
import css from './PetPage.module.css'

/** Specification for one numeric field rendered by {@link PetNumericGridField}. */
export interface PetNumericGridFieldSpec {
  readonly key: string
  readonly labelKey: PetKey
  readonly id: string
  readonly value: number
  readonly min?: number | undefined
  readonly max?: number | undefined
  readonly step?: number | undefined
}

/**
 * Render one labelled numeric input bound to a profile draft key.
 * @param props - Field key, label, draft value, bounds, disabled state, and change/blur callbacks.
 * @returns Labelled numeric input row.
 */
export function PetNumericGridField({
  fieldKey,
  id,
  label,
  value,
  min,
  max,
  step,
  disabled,
  onFieldChange,
  onFieldBlur,
}: {
  readonly fieldKey: string
  readonly id: string
  readonly label: string
  readonly value: string
  readonly min?: number | undefined
  readonly max?: number | undefined
  readonly step?: number | undefined
  readonly disabled: boolean
  readonly onFieldChange: (fieldKey: string, raw: string) => void
  readonly onFieldBlur: (fieldKey: string) => void
}): React.JSX.Element {
  const handleChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    onFieldChange(fieldKey, event.target.value)
  }, [fieldKey, onFieldChange])
  const handleBlur = useCallback(() => {
    onFieldBlur(fieldKey)
  }, [fieldKey, onFieldBlur])
  return <label htmlFor={id} className={css.field}>
    <span className={css.fieldLabel}>{label}</span>
    <Input
      id={id}
      type="number"
      min={min}
      max={max}
      step={step}
      value={value}
      disabled={disabled}
      onChange={handleChange}
      onBlur={handleBlur}
    />
  </label>
}
