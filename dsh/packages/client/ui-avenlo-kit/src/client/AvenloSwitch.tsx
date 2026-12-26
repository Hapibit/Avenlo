/** Avenlo-styled toggle switch backed by `--dsw-*` and `--avenlo-*` theme tokens. */
import clsx from 'clsx'
import css from './AvenloSwitch.module.css'

/** Props for {@link AvenloSwitch}. */
export interface AvenloSwitchProps {
  /** Controlled on/off state. */
  readonly checked: boolean
  /** Invoked with the requested next state when clicked. */
  readonly onChange: (next: boolean) => void
  /** Localized accessible name, required so no toggle ships unnamed. */
  readonly label: string
  /** Disables user input. */
  readonly disabled?: boolean | undefined
  /** Optional localized hover tooltip. */
  readonly title?: string | undefined
  /** Optional element id referenced by `aria-describedby`. */
  readonly describedBy?: string | undefined
  /** Extra class for layout placement. */
  readonly className?: string | undefined
}

/**
 * Render an Avenlo-styled toggle switch without modifying upstream `ui-primitives`.
 * @param props - Controlled state, change handler, accessible label, and optional presentation props.
 * @returns Accessible `role="switch"` button element.
 */
export function AvenloSwitch({
  checked,
  onChange,
  label,
  disabled = false,
  title,
  describedBy,
  className,
}: AvenloSwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-describedby={describedBy}
      title={title}
      disabled={disabled}
      className={clsx(css.switch, className)}
      onClick={() => { onChange(!checked) }}
    >
      <span className={css.thumb} />
    </button>
  )
}
