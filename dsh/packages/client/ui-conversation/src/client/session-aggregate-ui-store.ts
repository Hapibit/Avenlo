/**
 * Shared client UI state for the Session Aggregated Context Card:
 * coordinates open/collapsed posture between the top header toggle button and the docked/floating card,
 * tracks responsive viewport width (`>= 1240px`), and observes Right Sidebar expansion state.
 */
import { useEffect, useState, useSyncExternalStore } from 'react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  AVENLO_CLOSE_RIGHTBAR_EVENT,
  AVENLO_SIDEBAR_RIGHT_STATE_EVENT,
} from './session-aggregate-definition.ts'

/** Viewport width threshold where the aggregated card docks as a 288px right column instead of a popover. */
export const AGGREGATE_CARD_WIDE_BREAKPOINT = 1240

interface SessionAggregateUiState {
  readonly desktopOpenBySession: Readonly<Record<string, boolean>>
  readonly narrowOpenBySession: Readonly<Record<string, boolean>>
}

const INITIAL_UI_STATE: SessionAggregateUiState = {
  desktopOpenBySession: {},
  narrowOpenBySession: {},
}

const sessionAggregateUiStore = createSnapshotStore<SessionAggregateUiState>(INITIAL_UI_STATE)

/** Resolve whether the aggregated card should currently be visible for a session. */
export function isSessionAggregateCardOpen(
  state: SessionAggregateUiState,
  sessionId: string | undefined,
  wide: boolean,
  sidebarRightOpen: boolean,
): boolean {
  if (sessionId === undefined || sidebarRightOpen) return false
  if (wide) return state.desktopOpenBySession[sessionId] ?? true
  return state.narrowOpenBySession[sessionId] ?? false
}

/** Toggle the aggregated card open or closed for one Session. */
export function toggleSessionAggregateCard(
  sessionId: string,
  wide: boolean,
  sidebarRightOpen: boolean,
): void {
  const current = sessionAggregateUiStore.getSnapshot()
  if (sidebarRightOpen) {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(AVENLO_CLOSE_RIGHTBAR_EVENT, { detail: { sessionId } }))
    }
    setSessionAggregateCardOpen(sessionId, true, wide)
    return
  }
  const open = isSessionAggregateCardOpen(current, sessionId, wide, false)
  setSessionAggregateCardOpen(sessionId, !open, wide)
}

/** Explicitly set the aggregated card open/closed preference for one Session. */
export function setSessionAggregateCardOpen(sessionId: string, open: boolean, wide: boolean): void {
  const current = sessionAggregateUiStore.getSnapshot()
  if (wide) {
    if (current.desktopOpenBySession[sessionId] === open) return
    sessionAggregateUiStore.set({
      ...current,
      desktopOpenBySession: { ...current.desktopOpenBySession, [sessionId]: open },
    })
    return
  }
  if (current.narrowOpenBySession[sessionId] === open) return
  sessionAggregateUiStore.set({
    ...current,
    narrowOpenBySession: { ...current.narrowOpenBySession, [sessionId]: open },
  })
}

/** Observe whether the aggregated card is open for the given Session and viewport posture. */
export function useSessionAggregateCardOpen(
  sessionId: string | undefined,
  wide: boolean,
  sidebarRightOpen: boolean,
): boolean {
  return useSyncExternalStore(
    listener => sessionAggregateUiStore.subscribe(listener),
    () => isSessionAggregateCardOpen(sessionAggregateUiStore.getSnapshot(), sessionId, wide, sidebarRightOpen),
  )
}

/** Reset UI open preferences between unit tests. */
export function resetSessionAggregateUiStoreForTests(): void {
  sessionAggregateUiStore.set(INITIAL_UI_STATE)
}

const WIDE_MEDIA_QUERY = `(min-width: ${AGGREGATE_CARD_WIDE_BREAKPOINT}px)`

function readViewportWide(): boolean {
  if (typeof window === 'undefined') return true
  if (typeof window.innerWidth === 'number' && window.innerWidth > 0) {
    return window.innerWidth >= AGGREGATE_CARD_WIDE_BREAKPOINT
  }
  const mediaQuery = typeof window.matchMedia === 'function'
    ? window.matchMedia(WIDE_MEDIA_QUERY)
    : null
  if (mediaQuery !== null && typeof mediaQuery.matches === 'boolean') {
    return mediaQuery.matches
  }
  return true
}

/** Track whether the viewport can host the docked 288px right column (`>= 1240px`). */
export function useViewportWide(): boolean {
  const [wide, setWide] = useState<boolean>(readViewportWide)
  useEffect(() => {
    if (typeof window === 'undefined') return
    const sync = (): void => {
      setWide(readViewportWide())
    }
    sync()
    window.addEventListener('resize', sync)
    window.addEventListener('focus', sync)
    const mediaQuery = typeof window.matchMedia === 'function'
      ? window.matchMedia(WIDE_MEDIA_QUERY)
      : null
    const hasMediaChangeListener = mediaQuery !== null && typeof mediaQuery.addEventListener === 'function'
    if (hasMediaChangeListener) {
      mediaQuery.addEventListener('change', sync)
    }
    let resizeObserver: ResizeObserver | null = null
    const rootElement = typeof document !== 'undefined' ? document.documentElement : null
    if (typeof ResizeObserver !== 'undefined' && rootElement !== null) {
      resizeObserver = new ResizeObserver(sync)
      resizeObserver.observe(rootElement)
    }
    const hasDocument = typeof document !== 'undefined'
    if (hasDocument) {
      document.addEventListener('visibilitychange', sync)
    }
    return () => {
      window.removeEventListener('resize', sync)
      window.removeEventListener('focus', sync)
      if (hasMediaChangeListener && typeof mediaQuery.removeEventListener === 'function') {
        mediaQuery.removeEventListener('change', sync)
      }
      resizeObserver?.disconnect()
      if (hasDocument) {
        document.removeEventListener('visibilitychange', sync)
      }
    }
  }, [])
  return wide
}

function readSidebarRightOpenFromDom(sessionId: string | undefined): boolean {
  if (typeof document === 'undefined') return false
  const panels = document.querySelectorAll<HTMLElement>('[data-sidebar-right-panel][data-sidebar-right-open]')
  for (const panel of panels) {
    if (panel.closest('[hidden]') !== null) continue
    const ownerSession = panel.getAttribute('data-sidebar-right-session')
    if (sessionId !== undefined && ownerSession !== null && ownerSession !== sessionId) continue
    return true
  }
  return false
}

/**
 * Observe whether the full Right Sidebar is currently expanded for the active Session.
 * Combines live CustomEvent notifications from `ui-sidebar-right` with a DOM MutationObserver fallback.
 */
export function useSidebarRightOpen(sessionId: string | undefined): boolean {
  const [open, setOpen] = useState<boolean>(() => readSidebarRightOpenFromDom(sessionId))
  useEffect(() => {
    setOpen(readSidebarRightOpenFromDom(sessionId))
    if (typeof window === 'undefined' || typeof document === 'undefined') return
    const onState = (event: Event): void => {
      const detail = (event as CustomEvent<{ readonly sessionId?: unknown; readonly open?: unknown } | undefined>).detail
      if (detail === undefined || typeof detail.open !== 'boolean') return
      if (sessionId !== undefined && typeof detail.sessionId === 'string' && detail.sessionId !== sessionId) return
      setOpen(detail.open)
    }
    window.addEventListener(AVENLO_SIDEBAR_RIGHT_STATE_EVENT, onState)
    let observer: MutationObserver | null = null
    if (typeof MutationObserver !== 'undefined') {
      observer = new MutationObserver(() => {
        setOpen(readSidebarRightOpenFromDom(sessionId))
      })
      observer.observe(document.body, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['data-sidebar-right-open', 'hidden'],
      })
    }
    return () => {
      window.removeEventListener(AVENLO_SIDEBAR_RIGHT_STATE_EVENT, onState)
      observer?.disconnect()
    }
  }, [sessionId])
  return open
}
