/** Pick the target Session and what the graph prompt asks the model to do. */
import { MenuSurface } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { useCallback, useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import { createPortal } from 'react-dom'
import { clampOverlayMenu, moveMenuFocus } from './graph-tab-helpers.ts'
import { useOverlayMenuDismiss } from './useOverlayMenuDismiss.ts'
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
const RELATIVE_TIME = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'narrow' })

/** Coarse recency label; identical titles stay distinguishable in the list. */
function relativeTime(updatedAt: number): string {
  const minutes = Math.max(1, Math.round((Date.now() - updatedAt) / 60000))
  if (minutes < 60) return RELATIVE_TIME.format(-minutes, 'minute')
  const hours = Math.round(minutes / 60)
  if (hours < 24) return RELATIVE_TIME.format(-hours, 'hour')
  return RELATIVE_TIME.format(-Math.round(hours / 24), 'day')
}

/** Anchored menu: choose a target Session, then the intent sent to it. */
export function SendMenu({
  x, y, labels, groups, targetId, onTargetChange, onPick, onClose,
}: SendMenuProps): React.JSX.Element {
  const menuRef = useRef<HTMLDivElement>(null)
  const targetButtonRef = useRef<HTMLButtonElement>(null)
  const listboxRef = useRef<HTMLDivElement>(null)
  const [targetsOpen, setTargetsOpen] = useState(false)
  const targetsOpenRef = useRef(targetsOpen)
  targetsOpenRef.current = targetsOpen
  const { left, top } = clampOverlayMenu(x, y, MENU_WIDTH, MENU_HEIGHT)
  const current = groups.flatMap(group => group.sessions).find(target => target.sessionId === targetId)

  useOverlayMenuDismiss({
    open: true,
    menuRef,
    onClose,
    restorePreviousFocus: true,
    onBeforeEscape: () => {
      if (!targetsOpenRef.current) return false
      setTargetsOpen(false)
      targetButtonRef.current?.focus({ preventScroll: true })
      return true
    },
  })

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

  const handleMenuKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (targetsOpen && listboxRef.current?.contains(event.target as Node) === true) {
      moveMenuFocus(listboxRef.current, event, '[role="option"]')
      return
    }
    moveMenuFocus(menuRef.current, event)
  }, [targetsOpen])

  return createPortal((
    <MenuSurface
      ref={menuRef}
      compact
      role="group"
      aria-label={labels.title}
      className={css.menu}
      style={{ left, top }}
      tabIndex={-1}
      onKeyDown={handleMenuKeyDown}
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
