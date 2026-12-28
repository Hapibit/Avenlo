/** Structured key-value and compact item-list tool card archetype. */
import { memo, type ReactNode } from 'react'
import clsx from 'clsx'
import { AvenloToolRow, useDisclosureState, type AvenloToolStatus } from './AvenloToolRow.tsx'
import css from './AvenloToolCard.module.css'

/** One labeled key-value field inside {@link AvenloKeyValueCard}. */
export interface AvenloKeyValueField {
  readonly label: string
  readonly value: string
  readonly mono?: boolean | undefined
}

/** One compact list row inside {@link AvenloKeyValueCard}. */
export interface AvenloKeyValueListItem {
  readonly title: string
  readonly meta?: string | undefined
  readonly detail?: string | undefined
  readonly tone?: 'neutral' | 'success' | 'warn' | 'error' | undefined
}

/** Props for {@link AvenloKeyValueCard}. */
export interface AvenloKeyValueCardProps {
  /** Machine tool identifier stamped on `data-avenlo-tool-card`. */
  readonly toolName: string
  /** Leading 16px tool glyph. */
  readonly icon: ReactNode
  /** Localized primary row title. */
  readonly title: string
  /** Optional inline summary text. */
  readonly summary?: string | undefined
  /** Current execution lifecycle status. */
  readonly status: AvenloToolStatus
  /** Optional localized status pill text. */
  readonly statusLabel?: string | undefined
  /** Optional structured key-value fields rendered as a `<dl>` grid. */
  readonly fields?: readonly AvenloKeyValueField[] | undefined
  /** Optional compact item list rendered beneath fields. */
  readonly items?: readonly AvenloKeyValueListItem[] | undefined
  /** Optional secondary narrative note. */
  readonly note?: string | undefined
  /** Optional error text shown inside an alert box. */
  readonly errorText?: string | undefined
  /** Optional footer slot beneath card details. */
  readonly footer?: ReactNode
  /** Optional inline header accessory rendered beside the status pill. */
  readonly headerAccessory?: ReactNode
  /** Optional inspector callback. */
  readonly inspect?: (() => void) | undefined
  /** Localized inspector button label. */
  readonly inspectLabel?: string | undefined
  /** Controlled expanded state. */
  readonly open?: boolean | undefined
  /** Initial expanded state when uncontrolled. */
  readonly defaultOpen?: boolean | undefined
  /** Toggle notification callback. */
  readonly onToggle?: (() => void) | undefined
  /** Optional extra class merged onto the card root. */
  readonly className?: string | undefined
}

/**
 * Render a structured tool card combining {@link AvenloToolRow} with a `<dl>` key-value grid,
 * compact item list, optional note, error notice, and footer.
 * @param props - Card metadata, fields, item rows, and disclosure controls.
 * @returns Memoized key-value tool card element.
 */
export const AvenloKeyValueCard = memo(function AvenloKeyValueCard({
  toolName,
  icon,
  title,
  summary,
  status,
  statusLabel,
  fields,
  items,
  note,
  errorText,
  footer,
  headerAccessory,
  inspect,
  inspectLabel,
  open: controlledOpen,
  defaultOpen,
  onToggle,
  className,
}: AvenloKeyValueCardProps) {
  const [open, handleToggle] = useDisclosureState(controlledOpen, defaultOpen, onToggle)
  const hasFields = fields !== undefined && fields.length > 0
  const hasItems = items !== undefined && items.length > 0
  const hasNote = note !== undefined && note.length > 0
  const hasError = errorText !== undefined && errorText.length > 0
  const hasFooter = footer !== undefined && footer !== null && footer !== false
  const expandable = hasFields || hasItems || hasNote || hasError || hasFooter

  return (
    <AvenloToolRow
      toolName={toolName}
      icon={icon}
      title={title}
      summary={summary}
      status={status}
      statusLabel={statusLabel}
      open={open}
      expandable={expandable}
      onToggle={handleToggle}
      headerAccessory={headerAccessory}
      inspect={inspect}
      inspectLabel={inspectLabel}
      className={className}
    >
      {expandable && (
        <>
          {hasFields && (
            <dl className={css.kvGrid}>
              {fields.map((field, index) => (
                <div key={`${field.label}-${index}`} className={css.kvRow}>
                  <dt className={css.kvLabel}>{field.label}</dt>
                  <dd className={clsx(css.kvValue, field.mono === true && css.mono)}>{field.value}</dd>
                </div>
              ))}
            </dl>
          )}
          {hasItems && (
            <ul className={css.itemList}>
              {items.map((item, index) => (
                <li key={`${item.title}-${index}`} className={css.itemRow} data-tone={item.tone ?? 'neutral'}>
                  <div className={css.itemHead}>
                    <span className={css.itemTitle}>{item.title}</span>
                    {item.meta !== undefined && item.meta.length > 0 && (
                      <span className={css.itemMeta}>{item.meta}</span>
                    )}
                  </div>
                  {item.detail !== undefined && item.detail.length > 0 && (
                    <p className={css.itemDetail}>{item.detail}</p>
                  )}
                </li>
              ))}
            </ul>
          )}
          {hasNote && <p className={css.note}>{note}</p>}
          {hasError && <div className={css.errorBox} role="alert">{errorText}</div>}
          {hasFooter && <div className={css.footer}>{footer}</div>}
        </>
      )}
    </AvenloToolRow>
  )
})
