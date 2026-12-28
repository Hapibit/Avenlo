import { useRef, type CSSProperties } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { MemoryKey, NS } from './locales.ts'

/** Shared keyboard-arrow segmented button fieldset used across capsule and companion hero surfaces. */
export function CompanionSegmentedFieldset<Value extends string>({
  t,
  ariaLabel,
  value,
  options,
  disabled,
  fieldsetClassName,
  optionClassName,
  slidingPillClassName,
  dataAttr,
  onSelect,
}: {
  readonly t: TranslateNS<typeof NS>
  readonly ariaLabel: string
  readonly value: Value
  readonly options: readonly { readonly value: Value; readonly key: MemoryKey }[]
  readonly disabled: boolean
  readonly fieldsetClassName: string | undefined
  readonly optionClassName: string | undefined
  readonly slidingPillClassName?: string | undefined
  readonly dataAttr?: Record<string, string> | undefined
  readonly onSelect: (next: Value) => void
}): React.JSX.Element {
  const buttonRefs = useRef<(HTMLButtonElement | null)[]>([])
  const activeIndex = Math.max(0, options.findIndex(option => option.value === value))
  const hasSlidingPill = slidingPillClassName !== undefined
  return (
    <fieldset
      className={fieldsetClassName}
      aria-label={ariaLabel}
      {...(hasSlidingPill ? {
        'data-has-sliding-pill': 'true',
        style: { '--seg-index': activeIndex, '--seg-count': options.length } as CSSProperties,
      } : {})}
      {...dataAttr}
    >
      {hasSlidingPill && <span className={slidingPillClassName} aria-hidden="true" />}
      {options.map((option, index) => (
        <button
          key={option.value}
          ref={(node) => { buttonRefs.current[index] = node }}
          type="button"
          className={optionClassName}
          aria-pressed={value === option.value}
          disabled={disabled}
          onClick={() => { onSelect(option.value) }}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
            event.preventDefault()
            const delta = event.key === 'ArrowRight' ? 1 : -1
            buttonRefs.current[(index + delta + options.length) % options.length]?.focus()
          }}
        >
          {t(option.key)}
        </button>
      ))}
    </fieldset>
  )
}
