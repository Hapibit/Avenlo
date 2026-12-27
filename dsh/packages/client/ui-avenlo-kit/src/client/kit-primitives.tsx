/** Cordis-free, zero-fallback-copy layout and status primitives for Avenlo browser surfaces. */
import { memo, useCallback, useState, type ReactNode, type SyntheticEvent } from 'react'
import clsx from 'clsx'
import { StateDot } from '@deepseek-ai/dsh-client-ui-primitives/client'
import css from './kit-primitives.module.css'

/** Props for {@link EmptyState}. */
export interface EmptyStateProps {
  /** Optional leading icon element. */
  readonly icon?: ReactNode
  /** Localized primary empty-state heading. */
  readonly title: string
  /** Optional localized supporting description. */
  readonly description?: string | undefined
  /** Optional action button or link slot. */
  readonly action?: ReactNode
  /** Use tighter padding for sidebars and embedded cards. */
  readonly compact?: boolean | undefined
  /** Optional extra class merged onto the container. */
  readonly className?: string | undefined
}

/**
 * Render a structured empty-state placeholder with caller-supplied localized copy.
 * @param props - Heading, optional icon, description, and action slot.
 * @returns Memoized empty-state section.
 */
export const EmptyState = memo(function EmptyState({
  icon,
  title,
  description,
  action,
  compact = false,
  className,
}: EmptyStateProps) {
  return (
    <div className={clsx(css.emptyState, compact && css.emptyStateCompact, className)}>
      {icon !== undefined && icon !== null && icon !== false && (
        <span className={css.emptyIcon} aria-hidden="true">{icon}</span>
      )}
      <p className={css.emptyTitle}>{title}</p>
      {description !== undefined && description.length > 0 && (
        <p className={css.emptyDescription}>{description}</p>
      )}
      {action !== undefined && action !== null && action !== false && (
        <div className={css.emptyAction}>{action}</div>
      )}
    </div>
  )
})

/** Visual tone for {@link InlineConfirmBar}. */
export type InlineConfirmTone = 'neutral' | 'warn' | 'danger'

/** Props for {@link InlineConfirmBar}. */
export interface InlineConfirmBarProps {
  /** Localized confirmation prompt message. */
  readonly message: string
  /** Localized confirm button label. */
  readonly confirmLabel: string
  /** Localized cancel button label. */
  readonly cancelLabel: string
  /** Invoked when the user confirms the action. */
  readonly onConfirm: () => void
  /** Invoked when the user dismisses the prompt. */
  readonly onCancel: () => void
  /** Visual severity tone (default `'warn'`). */
  readonly tone?: InlineConfirmTone | undefined
  /** Disable both action buttons while an async mutation is in flight. */
  readonly busy?: boolean | undefined
  /** Optional extra class merged onto the bar container. */
  readonly className?: string | undefined
}

const CONFIRM_BUTTON_TONE_CLASS: Record<InlineConfirmTone, string | undefined> = {
  neutral: css.confirmButtonPrimary,
  warn: css.confirmButtonWarn,
  danger: css.confirmButtonDanger,
}

/**
 * Render an inline confirmation strip without modal interruption.
 * @param props - Prompt message, action labels, callbacks, severity tone, and busy state.
 * @returns Memoized inline confirmation bar.
 */
export const InlineConfirmBar = memo(function InlineConfirmBar({
  message,
  confirmLabel,
  cancelLabel,
  onConfirm,
  onCancel,
  tone = 'warn',
  busy = false,
  className,
}: InlineConfirmBarProps) {
  return (
    <div className={clsx(css.confirmBar, className)} role="region" aria-label={message} data-tone={tone}>
      <p className={css.confirmMessage}>{message}</p>
      <div className={css.confirmActions}>
        <button
          type="button"
          className={css.confirmButton}
          disabled={busy}
          onClick={onCancel}
        >
          {cancelLabel}
        </button>
        <button
          type="button"
          className={clsx(css.confirmButton, CONFIRM_BUTTON_TONE_CLASS[tone])}
          disabled={busy}
          onClick={onConfirm}
        >
          {confirmLabel}
        </button>
      </div>
    </div>
  )
})

/** Semantic color accent for one metric cell in {@link MetricStrip}. */
export type MetricStripTone = 'neutral' | 'accent' | 'success' | 'warn' | 'error'

/** One metric cell rendered by {@link MetricStrip}. */
export interface MetricStripItem {
  readonly id?: string | undefined
  readonly label: string
  readonly value: string
  readonly hint?: string | undefined
  readonly tone?: MetricStripTone | undefined
}

/** Props for {@link MetricStrip}. */
export interface MetricStripProps {
  /** Ordered list of metric descriptors. */
  readonly items: readonly MetricStripItem[]
  /** Use compact cell sizing for narrow containers. */
  readonly dense?: boolean | undefined
  /** Optional extra class merged onto the `<dl>` root. */
  readonly className?: string | undefined
}

/**
 * Render a responsive horizontal strip of tabular-numeral metric cells.
 * @param props - Metric items, density option, and optional class name.
 * @returns Memoized `<dl>` metric strip.
 */
export const MetricStrip = memo(function MetricStrip({
  items,
  dense = false,
  className,
}: MetricStripProps) {
  return (
    <dl className={clsx(css.metricStrip, dense && css.metricStripDense, className)}>
      {items.map((item, index) => (
        <div key={item.id ?? `${item.label}-${index}`} className={css.metricCell}>
          <dt className={css.metricLabel}>{item.label}</dt>
          <dd className={css.metricValue} data-tone={item.tone ?? 'neutral'}>{item.value}</dd>
          {item.hint !== undefined && item.hint.length > 0 && (
            <span className={css.metricHint}>{item.hint}</span>
          )}
        </div>
      ))}
    </dl>
  )
})

/** Semantic visual tone for {@link StatusPill}. */
export type StatusPillTone = 'neutral' | 'accent' | 'success' | 'warn' | 'error' | 'running'

/** Props for {@link StatusPill}. */
export interface StatusPillProps {
  /** Localized pill text. */
  readonly label: string
  /** Semantic color tone (default `'neutral'`). */
  readonly tone?: StatusPillTone | undefined
  /** Show a leading status dot or ongoing spinner (default `true`). */
  readonly dot?: boolean | undefined
  /** Optional extra class merged onto the pill element. */
  readonly className?: string | undefined
}

/**
 * Render a rounded semantic status pill with optional dot or animated ongoing indicator.
 * @param props - Localized label, semantic tone, and dot toggle.
 * @returns Memoized status pill element.
 */
export const StatusPill = memo(function StatusPill({
  label,
  tone = 'neutral',
  dot = true,
  className,
}: StatusPillProps) {
  return (
    <span className={clsx(css.statusPill, className)} data-tone={tone}>
      {dot && (tone === 'running'
        ? <StateDot state="ongoing" size={10} />
        : <span className={css.statusDot} aria-hidden="true" />)}
      <span>{label}</span>
    </span>
  )
})

/** Props for {@link DisclosurePanel}. */
export interface DisclosurePanelProps {
  /** Localized summary header content rendered inside `<summary>`. */
  readonly summary: ReactNode
  /** Optional trailing metadata node inside the summary bar. */
  readonly meta?: ReactNode
  /** Optional leading icon rendered before `summary`. */
  readonly icon?: ReactNode
  /** Controlled expanded state for `<details>`. */
  readonly open?: boolean | undefined
  /** Initial expanded state when uncontrolled. */
  readonly defaultOpen?: boolean | undefined
  /** Callback fired when `<details>` toggles open or closed. */
  readonly onOpenChange?: ((open: boolean) => void) | undefined
  /** Collapsible panel body. */
  readonly children?: ReactNode
  /** Optional extra class merged onto the `<details>` root. */
  readonly className?: string | undefined
}

/**
 * Render a native `<details>` disclosure panel animated via `::details-content` and `interpolate-size: allow-keywords`.
 * @param props - Summary content, optional icon/meta, disclosure state, and panel body.
 * @returns Memoized native `<details>` disclosure panel.
 */
export const DisclosurePanel = memo(function DisclosurePanel({
  summary,
  meta,
  icon,
  open,
  defaultOpen,
  onOpenChange,
  children,
  className,
}: DisclosurePanelProps) {
  const [internalOpen, setInternalOpen] = useState(defaultOpen ?? false)
  const resolvedOpen = open ?? internalOpen

  const handleToggle = useCallback(
    (event: SyntheticEvent<HTMLDetailsElement>): void => {
      const nextOpen = event.currentTarget.open
      if (open === undefined) {
        setInternalOpen(nextOpen)
      }
      onOpenChange?.(nextOpen)
    },
    [onOpenChange, open],
  )

  return (
    <details
      className={clsx(css.disclosure, className)}
      open={resolvedOpen}
      onToggle={handleToggle}
    >
      <summary className={css.disclosureSummary}>
        <span className={css.disclosureLead}>
          {icon !== undefined && icon !== null && icon !== false && icon}
          <span>{summary}</span>
        </span>
        {meta !== undefined && meta !== null && meta !== false && (
          <span className={css.disclosureMeta}>{meta}</span>
        )}
      </summary>
      <div className={css.disclosureBody}>{children}</div>
    </details>
  )
})
