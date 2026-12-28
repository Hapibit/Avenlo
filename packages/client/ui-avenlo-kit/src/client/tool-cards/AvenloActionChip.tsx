/** Compact action-chip tool card archetype for memory, note, and draft mutation/recall tools. */
import { memo, useMemo, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import { AvenloToolRow, useDisclosureState, type AvenloToolStatus } from './AvenloToolRow.tsx'
import css from './AvenloToolCard.module.css'

/** Props for {@link AvenloActionChip}. */
export interface AvenloActionChipProps {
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
  /** Optional inline action controls rendered beside the summary without toggling disclosure. */
  readonly actions?: ReactNode
  /** Optional error text shown inside an alert box when expanded. */
  readonly errorText?: string | undefined
  /** Optional collapsible body details. */
  readonly children?: ReactNode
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

function stopMousePropagation(event: MouseEvent<HTMLSpanElement>): void {
  event.stopPropagation()
}

function stopKeyboardPropagation(event: KeyboardEvent<HTMLSpanElement>): void {
  event.stopPropagation()
}

/**
 * Render a mutation/recall tool chip composing {@link AvenloToolRow} with click-isolated inline actions
 * and an optional collapsible detail body.
 * @param props - Action chip metadata, lifecycle state, inline actions, and collapsible content.
 * @returns Memoized action chip tool card element.
 */
export const AvenloActionChip = memo(function AvenloActionChip({
  toolName,
  icon,
  title,
  summary,
  status,
  statusLabel,
  actions,
  errorText,
  children,
  inspect,
  inspectLabel,
  open: controlledOpen,
  defaultOpen,
  onToggle,
  className,
}: AvenloActionChipProps) {
  const [open, handleToggle] = useDisclosureState(controlledOpen, defaultOpen, onToggle)
  const hasError = errorText !== undefined && errorText.length > 0
  const hasChildren = children !== undefined && children !== null && children !== false
  const expandable = hasError || hasChildren

  const actionsAccessory = useMemo(() => {
    if (actions === undefined || actions === null || actions === false) return undefined
    return (
      <span
        className={css.inlineActions}
        onClick={stopMousePropagation}
        onKeyDown={stopKeyboardPropagation}
      >
        {actions}
      </span>
    )
  }, [actions])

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
      headerAccessory={actionsAccessory}
      inspect={inspect}
      inspectLabel={inspectLabel}
      className={className}
    >
      {expandable && (
        <>
          {hasError && <div className={css.errorBox} role="alert">{errorText}</div>}
          {hasChildren && children}
        </>
      )}
    </AvenloToolRow>
  )
})
