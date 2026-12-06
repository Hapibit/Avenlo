/** Pick the target Session and what the graph prompt asks the model to do. */
import { MenuSurface } from '@deepseek-ai/dsh-client-ui-primitives'
import { useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import { createPortal } from 'react-dom'
import { isImeComposing, moveMenuFocus } from './graph-tab-helpers.ts'
import css from './SendMenu.module.css'

export type SendIntent = 'ask' | 'edit'

/** One selectable target Session. */
export interface SendTarget {
  sessionId: string
  title: string
  updatedAt: number
}

/** Targets grouped under their Workspace. */
export interface SendTargetGroup {
  id: string
  title: string
  sessions: SendTarget[]
}

export interface SendMenuLabels {
  title: string
  target: string
  targetPlaceholder: string
  noSessions: string
  ask: string
  edit: string
}

export interface SendMenuProps {
  x: number
  y: number
  labels: SendMenuLabels
  groups: readonly SendTargetGroup[]
  targetId: string
  onTargetChange: (sessionId: string) => void
  onPick: (intent: SendIntent) => void
  onClose: () => void
}

const MENU_WIDTH = 260
const MENU_HEIGHT = 360
const VIEWPORT_MARGIN = 8
const RELATIVE_TIME = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'narrow' })

/** Coarse recency label; identical titles stay distinguishable in the list. */
function relativeTime(updatedAt: number): string {
  const minutes = Math.max(1, Math.round((Date.now() - updatedAt) / 60000))
  if (minutes < 60) return RELATIVE_TIME.format(-minutes, 'minute')
  const hours = Math.round(minutes / 60)
  if (hours < 24) return RELATIVE_TIME.format(-hours, 'hour')
  return RELATIVE_TIME.format(-Math.round(hours / 24), 'day')
}

function clamp(x: number, y: number): { left: number; top: number } {
  if (typeof window === 'undefined') return { left: x, top: y }
  return {
    left: Math.max(VIEWPORT_MARGIN, Math.min(x, window.innerWidth - MENU_WIDTH - VIEWPORT_MARGIN)),
    top: Math.max(VIEWPORT_MARGIN, Math.min(y, window.innerHeight - MENU_HEIGHT - VIEWPORT_MARGIN)),
  }
}

/** Anchored menu: choose a target Session, then the intent sent to it. */
export function SendMenu({
  x, y, labels, groups, targetId, onTargetChange, onPick, onClose,
}: SendMenuProps): React.JSX.Element {
  const menuRef = useRef<HTMLDivElement>(null)
  const targetButtonRef = useRef<HTMLButtonElement>(null)
  const listboxRef = useRef<HTMLDivElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const [targetsOpen, setTargetsOpen] = useState(false)
  const targetsOpenRef = useRef(targetsOpen)
  targetsOpenRef.current = targetsOpen
  const { left, top } = clamp(x, y)
  const current = groups.flatMap(group => group.sessions).find(target => target.sessionId === targetId)

  useEffect(() => {
    const onPointerDown = (event: MouseEvent): void => {
      if (menuRef.current?.contains(event.target as Node) !== true) onClose()
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || isImeComposing(event)) return
      event.preventDefault()
      event.stopImmediatePropagation()
      if (targetsOpenRef.current) {
        setTargetsOpen(false)
        targetButtonRef.current?.focus({ preventScroll: true })
        return
      }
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

  useEffect(() => {
    if (!targetsOpen) return
    const selectedOption = listboxRef.current?.querySelector<HTMLButtonElement>('[role="option"][aria-selected="true"]')
      ?? listboxRef.current?.querySelector<HTMLButtonElement>('[role="option"]')
    selectedOption?.focus({ preventScroll: false })
  }, [targetsOpen])

  const pick = (intent: SendIntent) => (): void => {
    onClose()
    onPick(intent)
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
      onKeyDown={(event) => {
        if (targetsOpen && listboxRef.current?.contains(event.target as Node) === true) {
          moveMenuFocus(listboxRef.current, event, '[role="option"]')
          return
        }
        moveMenuFocus(menuRef.current, event)
      }}
    >
      <div className={css.heading} title={labels.title}>{labels.title}</div>
      <div className={css.separator} aria-hidden="true" />
      <div className={css.targetSection}>
        <div className={css.targetLabel}>{labels.target}</div>
        <button
          ref={targetButtonRef}
          type="button"
          className={css.targetButton}
          aria-haspopup="listbox"
          aria-expanded={targetsOpen}
          onClick={() => { setTargetsOpen(value => !value) }}
        >
          <span className={css.targetName} title={current?.title}>{current?.title ?? labels.targetPlaceholder}</span>
          <svg
            className={`${css.chevron}${targetsOpen ? ` ${css.chevronOpen}` : ''}`}
            width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
          >
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>
        {targetsOpen && (
          <div ref={listboxRef} className={css.sessionList} role="listbox" aria-label={labels.target}>
            {groups.length === 0 && <div className={css.empty}>{labels.noSessions}</div>}
            {groups.map(group => (
              <div key={group.id} className={css.group}>
                <div className={css.groupTitle} title={group.title}>{group.title}</div>
                {group.sessions.map(session => (
                  <button
                    key={session.sessionId}
                    type="button"
                    role="option"
                    aria-selected={session.sessionId === targetId}
                    className={css.sessionRow}
                    data-selected={session.sessionId === targetId ? '' : undefined}
                    title={session.title}
                    onClick={() => {
                      onTargetChange(session.sessionId)
                      setTargetsOpen(false)
                      targetButtonRef.current?.focus({ preventScroll: true })
                    }}
                  >
                    <span className={css.check} aria-hidden="true">{session.sessionId === targetId ? '✓' : ''}</span>
                    <span className={css.sessionName}>{session.title}</span>
                    <span className={css.sessionTime}>{relativeTime(session.updatedAt)}</span>
                  </button>
                ))}
              </div>
            ))}
          </div>
        )}
      </div>
      <div className={css.separator} aria-hidden="true" />
      <button type="button" className={css.item} onClick={pick('ask')}>
        <span className={css.itemIcon}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true">
            <circle cx="12" cy="12" r="9" /><path d="M9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.7.4-1 1-1 1.7" /><path d="M12 17h.01" />
          </svg>
        </span>
        {labels.ask}
      </button>
      <button type="button" className={css.item} onClick={pick('edit')}>
        <span className={css.itemIcon}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5z" /><path d="m15 5 4 4" />
          </svg>
        </span>
        {labels.edit}
      </button>
    </MenuSurface>
  ), document.body)
}
