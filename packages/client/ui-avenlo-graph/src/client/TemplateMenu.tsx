/** Picker that starts a canvas from one of the layered or diagram templates. */
import { MenuSurface } from '@deepseek-ai/dsh-client-ui-primitives'
import { useEffect, useRef } from 'react'
import type * as React from 'react'
import { createPortal } from 'react-dom'
import { isImeComposing, moveMenuFocus } from './graph-tab-helpers.ts'
import { DIAGRAM_TEMPLATES, LAYERED_DIAGRAM_TEMPLATES, type DiagramTemplateId } from './templates.ts'
import css from './TemplateMenu.module.css'

export interface TemplateMenuLabels {
  title: string
  knowledge: string
  architecture: string
  exploration: string
  practice: string
  project: string
  dialogue: string
  flow: string
  state: string
  class: string
  er: string
  usecase: string
  component: string
  deployment: string
  sequence: string
  mathCalculus: string
  mathLinalg: string
  mathProbability: string
  mathProof: string
}

export interface TemplateMenuProps {
  x: number
  y: number
  labels: TemplateMenuLabels
  onPick: (id: DiagramTemplateId) => void
  onClose: () => void
}

const MENU_WIDTH = 220
const MENU_HEIGHT = 560
const VIEWPORT_MARGIN = 8
const LAYERED_SET: ReadonlySet<DiagramTemplateId> = new Set(LAYERED_DIAGRAM_TEMPLATES)

function clamp(x: number, y: number): { left: number; top: number } {
  if (typeof window === 'undefined') return { left: x, top: y }
  return {
    left: Math.max(VIEWPORT_MARGIN, Math.min(x, window.innerWidth - MENU_WIDTH - VIEWPORT_MARGIN)),
    top: Math.max(VIEWPORT_MARGIN, Math.min(y, window.innerHeight - MENU_HEIGHT - VIEWPORT_MARGIN)),
  }
}

function TemplateIcon({ id }: { id: DiagramTemplateId }): React.JSX.Element {
  switch (id) {
    case 'knowledge':
      return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="5" r="2.5" /><circle cx="5" cy="18" r="2.5" /><circle cx="19" cy="18" r="2.5" /><path d="M10.5 7 6.5 16M13.5 7l4 9M7.5 18h9" /></svg>
    case 'architecture':
      return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="5" rx="1.5" /><rect x="3" y="10" width="8" height="11" rx="1.5" /><rect x="13" y="10" width="8" height="11" rx="1.5" /></svg>
    case 'exploration':
      return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><polygon points="16.2 7.8 14.1 14.1 7.8 16.2 9.9 9.9 16.2 7.8" /></svg>
    case 'practice':
      return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m9 11 3 3L22 4" /><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" /></svg>
    case 'project':
      return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></svg>
    case 'dialogue':
      return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" /></svg>
    case 'flow':
      return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="5" rx="1" /><path d="M12 5.5h4l2 3-2 3h-4" /><circle cx="6" cy="18" r="2.5" /><path d="M6 12v3.5" /></svg>
    case 'state':
      return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true"><circle cx="6" cy="12" r="2.5" /><rect x="13" y="8" width="8" height="8" rx="3" /><path d="M8.5 12h4.5" /></svg>
    case 'class':
      return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2" /><path d="M3 9h18M3 15h18" /></svg>
    case 'er':
      return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2" /><path d="M3 9h18M9 9v12" /></svg>
    case 'usecase':
      return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true"><circle cx="6" cy="6" r="2.5" /><path d="M6 9v5M3 11h6M4.5 17l1.5-3 1.5 3" /><ellipse cx="16" cy="14" rx="5" ry="3.5" /></svg>
    case 'component':
      return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2" /><rect x="15" y="3" width="6" height="5" /><rect x="15" y="16" width="6" height="5" /></svg>
    case 'deployment':
      return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true"><path d="M4 9a4 4 0 0 1 2-7 5 5 0 0 1 9 1 4 4 0 0 1 3 6" /><path d="M4 13h16v7H4z" /><path d="M8 16h3M8 18h3" /></svg>
    case 'sequence':
      return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true"><path d="M5 4v16M12 4v16M19 4v16" /><path d="M5 9h7m-2-2 2 2-2 2" /><path d="M19 14h-7m2-2-2 2 2 2" /></svg>
    case 'mathCalculus':
      return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true"><path d="M3 18h18M5 18c2-8 5-12 7-12s4 10 7 4" /><path d="m7 9 9-4" /></svg>
    case 'mathLinalg':
      return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true"><path d="M4 20h16M4 20V4" /><path d="m4 20 11-5m-3-2 3 2-2 3" /><path d="m4 20 5-12m-3 2 3-2 2 3" /></svg>
    case 'mathProbability':
      return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true"><path d="M3 18h18" /><path d="M4 17c4 0 5-12 8-12s4 12 8 12" /></svg>
    case 'mathProof':
      return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true"><circle cx="12" cy="12" r="8" /><path d="M9 12.5 11 14.5 15.5 9.5" /></svg>
  }
}

/** Anchored template picker; the host swaps in the chosen starter canvas. */
export function TemplateMenu({ x, y, labels, onPick, onClose }: TemplateMenuProps): React.JSX.Element {
  const menuRef = useRef<HTMLDivElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const { left, top } = clamp(x, y)
  const classicTemplates = DIAGRAM_TEMPLATES.filter(id => !LAYERED_SET.has(id))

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
      {LAYERED_DIAGRAM_TEMPLATES.map(id => (
        <button
          key={id}
          type="button"
          className={css.item}
          onClick={() => { onClose(); onPick(id) }}
        >
          <span className={css.itemIcon}><TemplateIcon id={id} /></span>
          {labels[id]}
        </button>
      ))}
      <div className={css.separator} aria-hidden="true" />
      {classicTemplates.map(id => (
        <button
          key={id}
          type="button"
          className={css.item}
          onClick={() => { onClose(); onPick(id) }}
        >
          <span className={css.itemIcon}><TemplateIcon id={id} /></span>
          {labels[id]}
        </button>
      ))}
    </MenuSurface>
  ), document.body)
}
