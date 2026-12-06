/**
 * ThoughtDAG shape picker for the graph canvas. Fixed-positioned from the
 * pointer's viewport coordinates, portaled so canvas transforms cannot capture
 * it, and dismissed on Escape or an outside press. Picking a row closes the
 * menu first, then reports the chosen shape; the owner creates the node.
 */
import { MenuSurface } from '@deepseek-ai/dsh-client-ui-primitives'
import { useEffect, useRef, type ReactNode } from 'react'
import type * as React from 'react'
import { createPortal } from 'react-dom'
import { isImeComposing, moveMenuFocus } from './graph-tab-helpers.ts'
import { NODE_SHAPES, type NodeShape } from './graph.ts'
import css from './ShapeMenu.module.css'

/** Copy for the shape picker, supplied by the localized owner. */
export interface ShapeMenuLabels {
  title: string
  card: string
  process: string
  decision: string
  startend: string
  state: string
  class: string
  entity: string
  sequence: string
  actor: string
  usecase: string
  component: string
  database: string
  server: string
  cloud: string
}

export interface ShapeMenuProps {
  /** Pointer x in viewport CSS pixels. */
  x: number
  /** Pointer y in viewport CSS pixels. */
  y: number
  labels: ShapeMenuLabels
  onPick: (shape: NodeShape) => void
  /** Close the menu; called before a pick runs, and on Escape/outside press. */
  onClose: () => void
}

const MENU_WIDTH = 200
const MENU_HEIGHT = 560
const VIEWPORT_MARGIN = 8

/** Pull the pointer anchor inward so the menu never crosses the viewport edges. */
function clampMenuPosition(x: number, y: number): { left: number; top: number } {
  if (typeof window === 'undefined') return { left: x, top: y }
  return {
    left: Math.max(VIEWPORT_MARGIN, Math.min(x, window.innerWidth - MENU_WIDTH - VIEWPORT_MARGIN)),
    top: Math.max(VIEWPORT_MARGIN, Math.min(y, window.innerHeight - MENU_HEIGHT - VIEWPORT_MARGIN)),
  }
}

/** One 24-unit glyph per shape, drawn with the shared 1.75 stroke weight. */
const GLYPHS: Readonly<Record<NodeShape, ReactNode>> = {
  card: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="3" />
      <path d="M7 10h10" />
      <path d="M7 14h6" />
    </>
  ),
  process: <rect x="3" y="5" width="18" height="14" />,
  decision: <path d="M12 3 21 12l-9 9-9-9z" />,
  startend: <rect x="3" y="7" width="18" height="10" rx="5" />,
  state: <rect x="3" y="4" width="18" height="16" rx="6" />,
  class: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M3 9.33h18" />
      <path d="M3 14.67h18" />
    </>
  ),
  entity: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M3 9h18" />
      <path d="M9 9v11" />
      <path d="M9 13h12" />
      <path d="M9 17h12" />
    </>
  ),
  sequence: (
    <>
      <path d="M5 4v16" />
      <path d="M12 4v16" />
      <path d="M19 4v16" />
      <path d="M5 9h7" />
      <path d="m10 7 2 2-2 2" />
      <path d="M19 14h-7" />
      <path d="m14 12-2 2 2 2" />
    </>
  ),
  actor: (
    <>
      <circle cx="12" cy="5" r="2.5" />
      <path d="M12 7.5v6" />
      <path d="M7 10.5 12 9" />
      <path d="M17 10.5 12 9" />
      <path d="M12 13.5 8 21" />
      <path d="m12 13.5 4 7.5" />
    </>
  ),
  usecase: <ellipse cx="12" cy="12" rx="9" ry="6" />,
  component: (
    <>
      <rect x="4" y="4" width="12" height="8" rx="1" />
      <rect x="8" y="12" width="12" height="8" rx="1" />
    </>
  ),
  database: (
    <>
      <ellipse cx="12" cy="5.5" rx="8" ry="3" />
      <path d="M4 5.5v13a8 3 0 0 0 16 0v-13" />
      <path d="M4 12a8 3 0 0 0 16 0" />
    </>
  ),
  server: (
    <>
      <rect x="4" y="4" width="16" height="7" rx="1.5" />
      <rect x="4" y="13" width="16" height="7" rx="1.5" />
      <circle cx="16" cy="7.5" r="1" fill="currentColor" stroke="none" />
      <circle cx="16" cy="16.5" r="1" fill="currentColor" stroke="none" />
    </>
  ),
  cloud: <path d="M7 19h10.5a3.5 3.5 0 0 0 .9-6.9 5.5 5.5 0 0 0-10.8-1.7A4.5 4.5 0 0 0 7 19Z" />,
}

function ShapeGlyph({ shape }: { shape: NodeShape }): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {GLYPHS[shape]}
    </svg>
  )
}

/**
 * Shape rows for one insertion anchor. Keyboard focus lands on the menu itself
 * so Escape stays meaningful; the owner restores focus after closing.
 */
export function ShapeMenu({ x, y, labels, onPick, onClose }: ShapeMenuProps): React.JSX.Element {
  const menuRef = useRef<HTMLDivElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const { left, top } = clampMenuPosition(x, y)

  useEffect(() => {
    const onPointerDown = (event: MouseEvent): void => {
      if (menuRef.current?.contains(event.target as Node) !== true) onClose()
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || isImeComposing(event)) return
      event.preventDefault()
      event.stopImmediatePropagation()
      onClose()
      const prev = previousFocusRef.current
      if (prev !== null && prev.isConnected) prev.focus({ preventScroll: true })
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

  const pick = (shape: NodeShape) => (): void => {
    onClose()
    onPick(shape)
  }

  return createPortal((
    <MenuSurface
      ref={menuRef}
      compact
      role="menu"
      aria-label={labels.title}
      className={css.menu}
      style={{ left, top }}
      tabIndex={-1}
      onKeyDown={(event) => { moveMenuFocus(menuRef.current, event) }}
    >
      <div className={css.heading} title={labels.title}>{labels.title}</div>
      <div className={css.separator} aria-hidden="true" />
      {NODE_SHAPES.map(shape => (
        <button key={shape} type="button" role="menuitem" className={css.item} onClick={pick(shape)}>
          <span className={css.itemIcon}><ShapeGlyph shape={shape} /></span>
          {labels[shape]}
        </button>
      ))}
    </MenuSurface>
  ), document.body)
}
