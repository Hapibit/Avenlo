/**
 * ThoughtDAG-derived floating chrome for the graph canvas: the batch-selection
 * toolbar and the zoom cluster. Pure presentation — every value and callback
 * arrives through props, and nothing here reads ctx or stores.
 */
import type * as React from 'react'
import css from './GraphChrome.module.css'

export interface SelectionToolbarProps {
  /** Selected nodes plus edges; 0 keeps the bar unmounted. */
  count: number
  /** Pre-localized count text such as "3 项". */
  countLabel: string
  labels: {
    group: string
    openSubgraph?: string
    expandSubgraph?: string
    askSelection?: string
    interactiveExplain?: string
    practiceSelection?: string
    duplicate: string
    fit: string
    delete: string
    alignLeft: string
    alignTop: string
    distribute: string
  }
  /** Drill down into the linked child subgraph of the selected node or frame. */
  onOpenSubgraph?: () => void
  /** Request AI to expand the selected node or frame into a linked child subgraph. */
  onExpandSubgraph?: () => void
  /** Populate a follow-up question for the selected items in the owning Session. */
  onAskSelection?: () => void
  /** Populate an interactive simulation (`avenlo_explain_widget`) prompt for the selected node and its neighbors. */
  onInteractiveExplain?: () => void
  /** Protect selected practice targets and populate a guided practice draft in the owning Session. */
  onPracticeSelection?: () => void
  /** Delete the whole selection. */
  onDelete: () => void
  /** Duplicate the selection off to the side. */
  onDuplicate: () => void
  /** Fit the viewport to the graph. */
  onFit: () => void
  /** Align the selected nodes' left edges. */
  onAlignLeft?: () => void
  /** Align the selected nodes' top edges. */
  onAlignTop?: () => void
  /** Spread the selected nodes evenly along x. */
  onDistribute?: () => void
}

function AskChatIcon(): React.JSX.Element {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
      <path d="M12 7v4" />
      <path d="M12 14h.01" />
    </svg>
  )
}

function SubgraphIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M5 4v7a3 3 0 0 0 3 3h11" />
      <path d="m15 10 4 4-4 4" />
    </svg>
  )
}

function SparkleIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="m12 3 1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9Z" />
      <path d="M19 17v4M17 19h4" />
    </svg>
  )
}

function BoltIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M13 2 4 14h7l-1 8 9-12h-7z" />
    </svg>
  )
}

function PracticeIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="m14.7 6.3 3 3L8 19l-4 1 1-4Z" />
      <path d="m12.5 8.5 3 3" />
    </svg>
  )
}

function CopyIcon(): React.JSX.Element {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="8" y="8" width="14" height="14" rx="2" ry="2" />
      <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
    </svg>
  )
}

function FitIcon(): React.JSX.Element {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M8 3H5a2 2 0 0 0-2 2v3" />
      <path d="M21 8V5a2 2 0 0 0-2-2h-3" />
      <path d="M3 16v3a2 2 0 0 0 2 2h3" />
      <path d="M16 21h3a2 2 0 0 0 2-2v-3" />
    </svg>
  )
}

function TrashIcon(): React.JSX.Element {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M3 6h18" />
      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
      <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
      <path d="M10 11v6" />
      <path d="M14 11v6" />
    </svg>
  )
}

function AlignLeftIcon(): React.JSX.Element {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M4 3v18" />
      <rect x="8" y="5" width="12" height="5" rx="1" />
      <rect x="8" y="14" width="7" height="5" rx="1" />
    </svg>
  )
}

function AlignTopIcon(): React.JSX.Element {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M3 4h18" />
      <rect x="5" y="8" width="5" height="12" rx="1" />
      <rect x="14" y="8" width="5" height="7" rx="1" />
    </svg>
  )
}

function DistributeIcon(): React.JSX.Element {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="3" y="6" width="4" height="12" rx="1" />
      <rect x="10" y="6" width="4" height="12" rx="1" />
      <rect x="17" y="6" width="4" height="12" rx="1" />
    </svg>
  )
}

/**
 * Batch actions floating above the canvas bottom center, only while the box
 * selection holds at least one item (an empty selection stays unobstructed).
 * @param props - Selection count, localized labels, and action callbacks.
 * @returns Floating toolbar element or `null` when nothing is selected.
 */
export function SelectionToolbar(props: SelectionToolbarProps): React.JSX.Element | null {
  const {
    count,
    countLabel,
    labels,
    onOpenSubgraph,
    onExpandSubgraph,
    onAskSelection,
    onInteractiveExplain,
    onPracticeSelection,
    onDelete,
    onDuplicate,
    onFit,
    onAlignLeft,
    onAlignTop,
    onDistribute,
  } = props
  if (count === 0) return null
  const hasPrimaryActions = (
    (onOpenSubgraph !== undefined && labels.openSubgraph !== undefined) ||
    (onExpandSubgraph !== undefined && labels.expandSubgraph !== undefined) ||
    (onAskSelection !== undefined && labels.askSelection !== undefined) ||
    (onInteractiveExplain !== undefined && labels.interactiveExplain !== undefined) ||
    (onPracticeSelection !== undefined && labels.practiceSelection !== undefined)
  )
  return (
    <div className={css.selectionBar} role="toolbar" aria-label={labels.group}>
      <span className={css.selectionCount}>{countLabel}</span>
      <span className={css.divider} aria-hidden="true" />
      {onOpenSubgraph !== undefined && labels.openSubgraph !== undefined && (
        <button
          type="button"
          className={`${css.action} ${css.askAction ?? ''}`}
          title={labels.openSubgraph}
          aria-label={labels.openSubgraph}
          onClick={onOpenSubgraph}
        >
          <SubgraphIcon />
          <span className={css.askText}>{labels.openSubgraph}</span>
        </button>
      )}
      {onExpandSubgraph !== undefined && labels.expandSubgraph !== undefined && (
        <button
          type="button"
          className={`${css.action} ${css.askAction ?? ''}`}
          title={labels.expandSubgraph}
          aria-label={labels.expandSubgraph}
          onClick={onExpandSubgraph}
        >
          <SparkleIcon />
          <span className={css.askText}>{labels.expandSubgraph}</span>
        </button>
      )}
      {onAskSelection !== undefined && labels.askSelection !== undefined && (
        <button
          type="button"
          className={`${css.action} ${css.askAction ?? ''} ${css.askActionPrimary ?? ''}`}
          data-primary-action=""
          title={labels.askSelection}
          aria-label={labels.askSelection}
          onClick={onAskSelection}
        >
          <AskChatIcon />
          <span className={css.askText}>{labels.askSelection}</span>
        </button>
      )}
      {onInteractiveExplain !== undefined && labels.interactiveExplain !== undefined && (
        <button
          type="button"
          className={`${css.action} ${css.askAction ?? ''}`}
          title={labels.interactiveExplain}
          aria-label={labels.interactiveExplain}
          onClick={onInteractiveExplain}
        >
          <BoltIcon />
          <span className={css.askText}>{labels.interactiveExplain}</span>
        </button>
      )}
      {onPracticeSelection !== undefined && labels.practiceSelection !== undefined && (
        <button
          type="button"
          className={`${css.action} ${css.askAction ?? ''}`}
          title={labels.practiceSelection}
          aria-label={labels.practiceSelection}
          onClick={onPracticeSelection}
        >
          <PracticeIcon />
          <span className={css.askText}>{labels.practiceSelection}</span>
        </button>
      )}
      {hasPrimaryActions && <span className={css.divider} aria-hidden="true" />}
      <button
        type="button"
        className={css.action}
        title={labels.duplicate}
        aria-label={labels.duplicate}
        onClick={onDuplicate}
      >
        <CopyIcon />
      </button>
      <button
        type="button"
        className={css.action}
        title={labels.fit}
        aria-label={labels.fit}
        onClick={onFit}
      >
        <FitIcon />
      </button>
      {count > 1 && (
        <span className={css.arrangeGroup}>
          <button
            type="button"
            className={css.action}
            title={labels.alignLeft}
            aria-label={labels.alignLeft}
            onClick={onAlignLeft}
          >
            <AlignLeftIcon />
          </button>
          <button
            type="button"
            className={css.action}
            title={labels.alignTop}
            aria-label={labels.alignTop}
            onClick={onAlignTop}
          >
            <AlignTopIcon />
          </button>
          <button
            type="button"
            className={css.action}
            title={labels.distribute}
            aria-label={labels.distribute}
            onClick={onDistribute}
          >
            <DistributeIcon />
          </button>
        </span>
      )}
      <button
        type="button"
        className={`${css.action} ${css.actionDanger}`}
        title={labels.delete}
        aria-label={labels.delete}
        onClick={onDelete}
      >
        <TrashIcon />
      </button>
    </div>
  )
}

export interface ZoomBarProps {
  /** Current React Flow zoom factor; 1 means 100%. */
  zoom: number
  labels: { group: string; zoomIn: string; zoomOut: string; fit: string }
  onZoomIn: () => void
  onZoomOut: () => void
  onFit: () => void
}

function MinusIcon(): React.JSX.Element {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M5 12h14" />
    </svg>
  )
}

function PlusIcon(): React.JSX.Element {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M12 5v14" />
      <path d="M5 12h14" />
    </svg>
  )
}

/**
 * Compact zoom cluster for the canvas bottom-left corner: percent readout,
 * zoom steps, then fit.
 * @param props - Current zoom factor, localized labels, and zoom handlers.
 * @returns Floating zoom cluster element.
 */
export function ZoomBar(props: ZoomBarProps): React.JSX.Element {
  const { zoom, labels, onZoomIn, onZoomOut, onFit } = props
  return (
    <fieldset className={css.zoomBar} aria-label={labels.group}>
      <button
        type="button"
        className={css.zoomButton}
        title={labels.zoomOut}
        aria-label={labels.zoomOut}
        onClick={onZoomOut}
      >
        <MinusIcon />
      </button>
      <span className={css.zoomPercent}>{Math.round(zoom * 100)}%</span>
      <button
        type="button"
        className={css.zoomButton}
        title={labels.zoomIn}
        aria-label={labels.zoomIn}
        onClick={onZoomIn}
      >
        <PlusIcon />
      </button>
      <span className={css.divider} aria-hidden="true" />
      <button
        type="button"
        className={css.zoomButton}
        title={labels.fit}
        aria-label={labels.fit}
        onClick={onFit}
      >
        <FitIcon />
      </button>
    </fieldset>
  )
}
