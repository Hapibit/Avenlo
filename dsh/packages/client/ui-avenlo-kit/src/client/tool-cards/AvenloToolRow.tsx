/** Base disclosure row shared by all Avenlo chat tool-card archetypes. */
import { memo, useCallback, useMemo, useState, type ReactNode } from 'react'
import clsx from 'clsx'
import { DisclosureRow, InspectButton, StateDot, type StateDotState } from '@deepseek-ai/dsh-client-ui-primitives/client'
import css from './AvenloToolCard.module.css'

/** Execution lifecycle status rendered by Avenlo chat tool cards. */
export type AvenloToolStatus = 'preparing' | 'running' | 'done' | 'error' | 'stopped'

/** Props for {@link AvenloToolRow}. */
export interface AvenloToolRowProps {
  /** Machine tool identifier stamped on `data-avenlo-tool-card`. */
  readonly toolName: string
  /** Leading 16px tool glyph. */
  readonly icon: ReactNode
  /** Localized primary row title. */
  readonly title: string
  /** Optional compact summary shown inline beside the title. */
  readonly summary?: string | undefined
  /** Current execution status driving indicator state and shimmer. */
  readonly status: AvenloToolStatus
  /** Optional localized status pill label (omit for dot-only status). */
  readonly statusLabel?: string | undefined
  /** Controlled expanded state. */
  readonly open: boolean
  /** Whether the row can be expanded to reveal body content. */
  readonly expandable: boolean
  /** Toggle callback invoked when the header disclosure activates. */
  readonly onToggle: () => void
  /** Optional inline actions or metadata rendered beside the status indicator. */
  readonly headerAccessory?: ReactNode
  /** Optional inspector callback; displays hover-revealed {@link InspectButton} when paired with `inspectLabel`. */
  readonly inspect?: (() => void) | undefined
  /** Localized label for the hover-revealed {@link InspectButton}. */
  readonly inspectLabel?: string | undefined
  /** Expanded card body rendered inside the bordered panel container. */
  readonly children?: ReactNode
  /** Optional extra class merged onto the card root. */
  readonly className?: string | undefined
}

const STATUS_TO_DOT: Record<AvenloToolStatus, StateDotState> = {
  preparing: 'ongoing',
  running: 'ongoing',
  done: 'done',
  error: 'error',
  stopped: 'warning',
}

/**
 * Manage controlled or uncontrolled boolean disclosure state for tool-card archetypes.
 * @param controlledOpen - Optional externally controlled open boolean.
 * @param defaultOpen - Initial open state when uncontrolled (default `false`).
 * @param onToggle - Optional external toggle notification callback.
 * @returns Tuple of current open boolean and stable toggle callback.
 */
export function useDisclosureState(
  controlledOpen: boolean | undefined,
  defaultOpen: boolean | undefined,
  onToggle: (() => void) | undefined,
): readonly [boolean, () => void] {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen ?? false)
  const open = controlledOpen ?? uncontrolledOpen
  const handleToggle = useCallback((): void => {
    if (controlledOpen === undefined) {
      setUncontrolledOpen(previous => !previous)
    }
    onToggle?.()
  }, [controlledOpen, onToggle])
  return [open, handleToggle] as const
}

/**
 * Render one Avenlo tool-card disclosure row with semantic status indicator, optional inline accessory,
 * hover-revealed inspector button, and expanded surface container.
 * @param props - Tool metadata, lifecycle state, disclosure controls, and expanded content.
 * @returns Memoized tool-card row element.
 */
export const AvenloToolRow = memo(function AvenloToolRow({
  toolName,
  icon,
  title,
  summary,
  status,
  statusLabel,
  open,
  expandable,
  onToggle,
  headerAccessory,
  inspect,
  inspectLabel,
  children,
  className,
}: AvenloToolRowProps) {
  const running = status === 'preparing' || status === 'running'
  const dotState = STATUS_TO_DOT[status]
  const showInspect = inspect !== undefined && inspectLabel !== undefined && inspectLabel.length > 0

  const collapsedContent = useMemo(
    () => (summary !== undefined && summary.length > 0 ? <span className={css.summary}>{summary}</span> : undefined),
    [summary],
  )

  const accessoryNode = useMemo(
    () => (
      <span className={css.headerAccessory}>
        {headerAccessory}
        {statusLabel !== undefined && statusLabel.length > 0 ? (
          <span className={css.statusPill} data-status={status}>
            <StateDot state={dotState} size={running ? 11 : 8} />
            <span>{statusLabel}</span>
          </span>
        ) : (
          <span className={css.statusDotOnly} data-status={status}>
            <StateDot state={dotState} size={running ? 12 : 8} />
          </span>
        )}
        {showInspect && (
          <InspectButton label={inspectLabel} onClick={inspect} className={css.inspectButton} />
        )}
      </span>
    ),
    [dotState, headerAccessory, inspect, inspectLabel, running, showInspect, status, statusLabel],
  )

  return (
    <div
      className={clsx(css.root, className)}
      data-avenlo-tool-card={toolName}
      data-status={status}
      data-inspect-scope=""
    >
      <DisclosureRow
        icon={icon}
        title={title}
        running={running}
        open={open}
        expandable={expandable}
        expandOnRowClick
        keepContentWhenOpen
        onToggle={onToggle}
        collapsedContent={collapsedContent}
        headerAccessory={accessoryNode}
        rowClassName={css.row}
        contentClassName={css.content}
        contentLayoutClassName={css.contentLayout}
      >
        {children !== undefined && children !== null && children !== false && (
          <div className={css.body}>{children}</div>
        )}
      </DisclosureRow>
    </div>
  )
})
