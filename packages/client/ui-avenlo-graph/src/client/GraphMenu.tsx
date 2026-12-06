/**
 * ThoughtDAG-derived node context menu for the graph canvas. The menu is
 * fixed-positioned from the pointer's viewport coordinates, portaled so
 * canvas transforms cannot capture it, and dismissed on Escape or an outside
 * press. Pure presentation: the owner runs every action and decides whether a
 * confirmation is needed.
 */
import { MenuSurface } from '@deepseek-ai/dsh-client-ui-primitives'
import { useEffect, useRef } from 'react'
import type * as React from 'react'
import { createPortal } from 'react-dom'
import { isImeComposing, moveMenuFocus } from './graph-tab-helpers.ts'
import css from './GraphMenu.module.css'

export interface NodeMenuProps {
  /** Pointer x in viewport CSS pixels. */
  x: number
  /** Pointer y in viewport CSS pixels. */
  y: number
  /** Label of the node under the pointer, shown as the menu heading. */
  label: string
  labels: {
    rename: string
    copyText: string
    duplicate: string
    delete: string
    openReader?: string
    openSubgraph?: string
    expandSubgraphAi?: string
    createBlankSubgraph?: string
    interactiveExplain?: string
  }
  onRename: () => void
  onCopyText: () => void
  onOpenReader?: () => void
  onOpenSubgraph?: () => void
  onExpandSubgraphAi?: () => void
  onCreateBlankSubgraph?: () => void
  onInteractiveExplain?: () => void
  onDuplicate: () => void
  onDelete: () => void
  /** Close the menu; called before an action runs, and on Escape/outside press. */
  onClose: () => void
}

const MENU_WIDTH = 216
const MENU_HEIGHT = 276
const VIEWPORT_MARGIN = 8

/** Pull the pointer anchor inward so the menu never crosses the viewport edges. */
function clampMenuPosition(x: number, y: number): { left: number; top: number } {
  if (typeof window === 'undefined') return { left: x, top: y }
  return {
    left: Math.max(VIEWPORT_MARGIN, Math.min(x, window.innerWidth - MENU_WIDTH - VIEWPORT_MARGIN)),
    top: Math.max(VIEWPORT_MARGIN, Math.min(y, window.innerHeight - MENU_HEIGHT - VIEWPORT_MARGIN)),
  }
}

function PencilIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z" />
      <path d="m15 5 4 4" />
    </svg>
  )
}

function CopyIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <rect x="8" y="8" width="14" height="14" rx="2" ry="2" />
      <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
    </svg>
  )
}

function ReaderIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M4 5a2 2 0 0 1 2-2h9l5 5v11a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z" />
      <path d="M14 3v6h6" />
      <path d="M8 13h8M8 17h5" />
    </svg>
  )
}

function ClipboardIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <rect x="8" y="2" width="8" height="4" rx="1" />
      <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
      <path d="M9 12h6" />
      <path d="M9 16h6" />
    </svg>
  )
}

function TrashIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M3 6h18" />
      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
      <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
      <path d="M10 11v6" />
      <path d="M14 11v6" />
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

function PlusSquareIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <rect x="3" y="3" width="18" height="18" rx="2.5" />
      <path d="M12 8v8M8 12h8" />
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

/**
 * Right-click actions for one node: hierarchy drill-down/AI expand, interactive explain,
 * rename, duplicate, and the error-colored delete row.
 */
export function NodeMenu({
  x,
  y,
  label,
  labels,
  onRename,
  onCopyText,
  onOpenReader,
  onOpenSubgraph,
  onExpandSubgraphAi,
  onCreateBlankSubgraph,
  onInteractiveExplain,
  onDuplicate,
  onDelete,
  onClose,
}: NodeMenuProps): React.JSX.Element {
  const menuRef = useRef<HTMLDivElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const { left, top } = clampMenuPosition(x, y)

  const restoreFocus = (): void => {
    const prev = previousFocusRef.current
    if (prev !== null && prev.isConnected) {
      prev.focus({ preventScroll: true })
    }
  }

  useEffect(() => {
    const onPointerDown = (event: MouseEvent): void => {
      if (menuRef.current?.contains(event.target as Node) !== true) onClose()
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || isImeComposing(event)) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopImmediatePropagation()
        onClose()
        restoreFocus()
      }
    }
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [onClose])

  useEffect(() => {
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    menuRef.current?.focus({ preventScroll: true })
    return () => {
      const prev = previousFocusRef.current
      const active = document.activeElement
      const shouldRestore = active === null || active === document.body || menuRef.current?.contains(active) === true
      if (prev !== null && prev.isConnected && shouldRestore) {
        prev.focus({ preventScroll: true })
      }
    }
  }, [])

  const run = (action: () => void) => () => {
    onClose()
    action()
  }

  const hasHierarchyGroup = (onOpenSubgraph !== undefined && labels.openSubgraph !== undefined)
    || (onExpandSubgraphAi !== undefined && labels.expandSubgraphAi !== undefined)
    || (onCreateBlankSubgraph !== undefined && labels.createBlankSubgraph !== undefined)
    || (onInteractiveExplain !== undefined && labels.interactiveExplain !== undefined)

  return createPortal((
    <MenuSurface
      ref={menuRef}
      compact
      role="menu"
      aria-label={label}
      className={css.menu}
      style={{ left, top }}
      tabIndex={-1}
      onKeyDown={(event) => { moveMenuFocus(menuRef.current, event) }}
    >
      <div className={css.heading} title={label}>{label}</div>
      <div className={css.separator} aria-hidden="true" />
      {onOpenSubgraph !== undefined && labels.openSubgraph !== undefined && (
        <button type="button" className={css.item} onClick={run(onOpenSubgraph)}>
          <span className={css.itemIcon}><SubgraphIcon /></span>
          {labels.openSubgraph}
        </button>
      )}
      {onExpandSubgraphAi !== undefined && labels.expandSubgraphAi !== undefined && (
        <button type="button" className={css.item} onClick={run(onExpandSubgraphAi)}>
          <span className={css.itemIcon}><SparkleIcon /></span>
          {labels.expandSubgraphAi}
        </button>
      )}
      {onCreateBlankSubgraph !== undefined && labels.createBlankSubgraph !== undefined && (
        <button type="button" className={css.item} onClick={run(onCreateBlankSubgraph)}>
          <span className={css.itemIcon}><PlusSquareIcon /></span>
          {labels.createBlankSubgraph}
        </button>
      )}
      {onInteractiveExplain !== undefined && labels.interactiveExplain !== undefined && (
        <button type="button" className={css.item} onClick={run(onInteractiveExplain)}>
          <span className={css.itemIcon}><BoltIcon /></span>
          {labels.interactiveExplain}
        </button>
      )}
      {hasHierarchyGroup && <div className={css.separator} aria-hidden="true" />}
      <button type="button" className={css.item} onClick={run(onRename)}>
        <span className={css.itemIcon}><PencilIcon /></span>
        {labels.rename}
      </button>
      {onOpenReader !== undefined && labels.openReader !== undefined && (
        <button type="button" className={css.item} onClick={run(onOpenReader)}>
          <span className={css.itemIcon}><ReaderIcon /></span>
          {labels.openReader}
        </button>
      )}
      <button type="button" className={css.item} onClick={run(onCopyText)}>
        <span className={css.itemIcon}><ClipboardIcon /></span>
        {labels.copyText}
      </button>
      <button type="button" className={css.item} onClick={run(onDuplicate)}>
        <span className={css.itemIcon}><CopyIcon /></span>
        {labels.duplicate}
      </button>
      <div className={css.separator} aria-hidden="true" />
      <button type="button" className={`${css.item} ${css.danger}`} onClick={run(onDelete)}>
        <span className={css.itemIcon}><TrashIcon /></span>
        {labels.delete}
      </button>
    </MenuSurface>
  ), document.body)
}
