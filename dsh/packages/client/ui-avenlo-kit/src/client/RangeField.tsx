/** Accessible range slider field with tabular numeric readout and `--range-fill` progress styling. */
import { useId, useState, type CSSProperties, type ReactElement, type ReactNode } from 'react'
import clsx from 'clsx'
import css from './RangeField.module.css'

/** Props for {@link RangeField}. */
export interface RangeFieldProps {
  /** Optional DOM id assigned to the native range input. */
  readonly id?: string | undefined
  /** Visible field label associated with the range input. */
  readonly label: string
  /** Optional helper hint displayed beneath the slider and bound via `aria-describedby`. */
  readonly hint?: string | undefined
  /** Optional scale markers displayed below the track (for example low/mid/high labels). */
  readonly scaleLabels?: readonly string[] | undefined
  /** Controlled numeric value. */
  readonly value: number
  /** Minimum allowed value (default `0`). */
  readonly min?: number | undefined
  /** Maximum allowed value (default `100`). */
  readonly max?: number | undefined
  /** Step increment (default `1`). */
  readonly step?: number | undefined
  /** Disables interaction on the range input. */
  readonly disabled?: boolean | undefined
  /** Callback invoked with the next numeric value when the slider changes. */
  readonly onChange: (next: number) => void
  /** Optional formatter for the tabular value badge (defaults to `String(value)`). */
  readonly formatValue?: ((value: number) => ReactNode) | undefined
  /** Optional `aria-valuetext` override for assistive technologies. */
  readonly valueText?: string | undefined
  /** Extra class applied to the outer field container. */
  readonly className?: string | undefined
}

function computeRangeFillPercent(value: number, min: number, max: number): number {
  if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) {
    return 0
  }
  const ratio = ((value - min) / (max - min)) * 100
  return Math.min(100, Math.max(0, ratio))
}

/**
 * Render an accessible range slider field with label, tabular numeric readout, `--range-fill` progress track, and optional hint.
 * @param props - Slider bounds, value, label, hint, formatting options, and change callback.
 * @returns Labeled range field container.
 */
export function RangeField(props: RangeFieldProps): ReactElement {
  const {
    id,
    label,
    hint,
    scaleLabels,
    value,
    min = 0,
    max = 100,
    step = 1,
    disabled = false,
    onChange,
    formatValue,
    valueText,
    className,
  } = props

  const fallbackId = useId()
  const hintId = useId()
  const inputId = id ?? fallbackId
  const [dragging, setDragging] = useState(false)
  const [wasDisabled, setWasDisabled] = useState(disabled)
  if (wasDisabled !== disabled) {
    setWasDisabled(disabled)
    if (disabled) setDragging(false)
  }

  const safeValue = Number.isFinite(value) ? value : min
  const fillPercent = computeRangeFillPercent(safeValue, min, max)
  const fillStyle = { '--range-fill': `${fillPercent}%` } as CSSProperties
  const hasHint = hint !== undefined && hint.length > 0
  const displayValue = formatValue !== undefined ? formatValue(safeValue) : String(safeValue)

  return (
    <div
      className={clsx(css.root, className)}
      data-dragging={dragging && !disabled ? 'true' : undefined}
      style={fillStyle}
    >
      <div className={css.header}>
        <label htmlFor={inputId} className={css.label}>{label}</label>
        <span className={css.value} aria-hidden="true">{displayValue}</span>
      </div>
      <input
        id={inputId}
        type="range"
        className={css.input}
        min={min}
        max={max}
        step={step}
        value={safeValue}
        disabled={disabled}
        aria-describedby={hasHint ? hintId : undefined}
        aria-valuetext={valueText}
        style={fillStyle}
        onPointerDown={() => {
          if (!disabled) setDragging(true)
        }}
        onPointerUp={() => { setDragging(false) }}
        onPointerCancel={() => { setDragging(false) }}
        onBlur={() => { setDragging(false) }}
        onChange={(event) => {
          if (disabled) return
          onChange(Number(event.currentTarget.value))
        }}
      />
      {scaleLabels !== undefined && scaleLabels.length > 0 && (
        <div className={css.scale} aria-hidden="true">
          {scaleLabels.map((marker, index) => <span key={`${index}:${marker}`}>{marker}</span>)}
        </div>
      )}
      {hasHint && <p id={hintId} className={css.hint}>{hint}</p>}
    </div>
  )
}
