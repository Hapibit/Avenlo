/**
 * UML relationship picker for a graph edge. Fixed-positioned from the pointer's
 * viewport coordinates, portaled so canvas transforms cannot capture it, and
 * dismissed on Escape or an outside press. Picking a row closes the menu first,
 * then reports the chosen relationship; the owner updates the edge data.
 */
import { MenuSurface } from '@deepseek-ai/dsh-client-ui-primitives'
import { useEffect, useRef, type ReactNode } from 'react'
import type * as React from 'react'
import { createPortal } from 'react-dom'
import { isImeComposing, moveMenuFocus } from './graph-tab-helpers.ts'
import { EDGE_KINDS, type EdgeKind } from './graph.ts'
import css from './EdgeKindMenu.module.css'

/** Copy for the relationship picker, supplied by the localized owner. */
export interface EdgeKindMenuLabels {
  title: string
  association: string
  inheritance: string
  aggregation: string
  composition: string
  dependency: string
  labelPlaceholder: string
}

export interface EdgeKindMenuProps {
  /** Pointer x in viewport CSS pixels. */
  x: number
  /** Pointer y in viewport CSS pixels. */
  y: number
  /** Relationship already stored on the edge; undefined leaves every row unchecked. */
  current: EdgeKind | undefined
  labels: EdgeKindMenuLabels
  label: string
  onLabelChange: (label: string) => void
  onPick: (kind: EdgeKind) => void
  /** Close the menu; called before a pick runs, and on Escape/outside press. */
  onClose: () => void
}

const MENU_WIDTH = 200
const MENU_HEIGHT = 240
const VIEWPORT_MARGIN = 8

/** Pull the pointer anchor inward so the menu never crosses the viewport edges. */
function clampMenuPosition(x: number, y: number): { left: number; top: number } {
  if (typeof window === 'undefined') return { left: x, top: y }
  return {
    left: Math.max(VIEWPORT_MARGIN, Math.min(x, window.innerWidth - MENU_WIDTH - VIEWPORT_MARGIN)),
    top: Math.max(VIEWPORT_MARGIN, Math.min(y, window.innerHeight - MENU_HEIGHT - VIEWPORT_MARGIN)),
  }
}

/** One 24-unit UML glyph per relationship, drawn with the shared 1.75 stroke weight. */
const GLYPHS: Readonly<Record<EdgeKind, ReactNode>> = {
  association: (
    <>
      <path d="M3 12h12" />
      <path d="M21 12l-6-3.2v6.4z" fill="currentColor" stroke="none" />
    </>
  ),
  inheritance: (
    <>
      <path d="M3 12h10" />
      <path d="M20 12l-7-4v8z" />
    </>
  ),
  dependency: (
    <>
      <path d="M3 12h11" strokeDasharray="2.5 2.5" />
      <path d="M19 12l-5-3.2" />
      <path d="M19 12l-5 3.2" />
    </>
  ),
  aggregation: (
    <>
      <path d="M3 12h8" />
      <path d="M11 12l4-3 4 3-4 3z" />
    </>
  ),
  composition: (
    <>
      <path d="M3 12h8" />
      <path d="M11 12l4-3 4 3-4 3z" fill="currentColor" />
    </>
  ),
}

function EdgeKindGlyph({ kind }: { kind: EdgeKind }): React.JSX.Element {
  return (
    <svg
      className={kind === 'composition' ? css.accent : undefined}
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
      {GLYPHS[kind]}
    </svg>
  )
}

function CheckIcon(): React.JSX.Element {
  return (
    <svg
      className={css.check}
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.25"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="m2.5 8.5 3.5 3.5L13.5 4.5" />
    </svg>
  )
}

/**
 * Relationship rows for one edge. Keyboard focus lands on the menu itself so
 * Escape stays meaningful; the owner restores focus after closing.
 */
export function EdgeKindMenu({ x, y, current, labels, label, onLabelChange, onPick, onClose }: EdgeKindMenuProps): React.JSX.Element {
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

  const pick = (kind: EdgeKind) => (): void => {
    onClose()
    onPick(kind)
  }

  return createPortal((
    <MenuSurface
      ref={menuRef}
      compact
      role="group"
      aria-label={labels.title}
      className={css.menu}
      style={{ left, top }}
      tabIndex={-1}
      onKeyDown={(event) => { moveMenuFocus(menuRef.current, event) }}
    >
      <div className={css.heading} title={labels.title}>{labels.title}</div>
      <input
        className={css.labelInput}
        value={label}
        placeholder={labels.labelPlaceholder}
        aria-label={labels.labelPlaceholder}
        onChange={(event) =>{  onLabelChange(event.target.value) }}
        onClick={(event) =>{  event.stopPropagation() }}
      />
      <div className={css.separator} aria-hidden="true" />
      {EDGE_KINDS.map((kind) => {
        const isCurrent = kind === current
        return (
          <button
            key={kind}
            type="button"
            className={css.item}
            aria-current={isCurrent ? 'true' : undefined}
            onClick={pick(kind)}
          >
            <span className={css.itemIcon}><EdgeKindGlyph kind={kind} /></span>
            <span className={css.itemLabel}>{labels[kind]}</span>
            {isCurrent && <CheckIcon />}
          </button>
        )
      })}
    </MenuSurface>
  ), document.body)
}
