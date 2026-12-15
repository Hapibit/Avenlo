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

function isSessionAggregateCardOpen(
  state: SessionAggregateUiState,
  sessionId: string | undefined,
  wide: boolean,
  sidebarRightOpen: boolean,
): boolean {
  if (sessionId === undefined || sidebarRightOpen) return false
  if (wide) return state.desktopOpenBySession[sessionId] ?? true
  return state.narrowOpenBySession[sessionId] ?? false
}

/**
 * Toggle the aggregated card open or closed for one Session.
 * @param sessionId - Active Session identifier.
 * @param wide - Whether the viewport uses the wide docked layout.
 * @param sidebarRightOpen - Whether the full Right Sidebar currently covers the docked column.
 */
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

/**
 * Explicitly set the aggregated card open/closed preference for one Session.
 * @param sessionId - Active Session identifier.
 * @param open - Target visibility state.
 * @param wide - Whether to update the wide-docked or narrow-popover preference map.
 */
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

/**
 * Observe whether the aggregated card is open for the given Session and viewport posture.
 * @param sessionId - Active Session identifier, or `undefined` before selection.
 * @param wide - Whether the viewport uses the wide docked layout.
 * @param sidebarRightOpen - Whether the full Right Sidebar is currently expanded.
 * @returns True when the aggregated card should be visible.
 */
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

/**
 * Track whether the viewport can host the docked 288px right column (`>= 1240px`).
 * @returns True when the viewport meets {@link AGGREGATE_CARD_WIDE_BREAKPOINT}.
 */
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

function observeSidebarRightDom(
  sessionId: string | undefined,
  onSync: () => void,
): () => void {
  if (typeof MutationObserver === 'undefined') return () => {}
  const observedCols = new Set<Element>()
  const observedPanels = new Set<Element>()
  const observedAncestors = new Set<Element>()
  let colObserver: MutationObserver | null = null
  let panelAttrObserver: MutationObserver | null = null
  let rootObserver: MutationObserver | null = null

  const syncTargets = (): void => {
    const nextCols = new Set<Element>(document.querySelectorAll('[data-rightbar-col]'))
    const nextPanels = new Set<Element>(document.querySelectorAll('[data-sidebar-right-panel]'))
    const nextAncestors = new Set<Element>()
    for (const panel of nextPanels) {
      const sessionWrap = panel.closest('[data-sidebar-right-session]')
      if (sessionWrap !== null) nextAncestors.add(sessionWrap)
      const hiddenAncestor = panel.closest('[hidden]')
      if (hiddenAncestor !== null) nextAncestors.add(hiddenAncestor)
    }

    let changed = nextCols.size !== observedCols.size
      || nextPanels.size !== observedPanels.size
      || nextAncestors.size !== observedAncestors.size
    if (!changed) {
      for (const el of nextCols) if (!observedCols.has(el)) { changed = true; break }
    }
    if (!changed) {
      for (const el of nextPanels) if (!observedPanels.has(el)) { changed = true; break }
    }
    if (!changed) {
      for (const el of nextAncestors) if (!observedAncestors.has(el)) { changed = true; break }
    }
    if (!changed) return

    observedCols.clear()
    for (const el of nextCols) observedCols.add(el)
    observedPanels.clear()
    for (const el of nextPanels) observedPanels.add(el)
    observedAncestors.clear()
    for (const el of nextAncestors) observedAncestors.add(el)

    colObserver?.disconnect()
    for (const col of observedCols) {
      colObserver?.observe(col, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-sidebar-right-open', 'hidden'],
      })
    }

    panelAttrObserver?.disconnect()
    for (const panel of observedPanels) {
      if (![...observedCols].some(col => col.contains(panel))) {
        panelAttrObserver?.observe(panel, {
          attributes: true,
          attributeFilter: ['data-sidebar-right-open', 'hidden'],
        })
      }
    }
    for (const ancestor of observedAncestors) {
      if (![...observedCols].some(col => col.contains(ancestor))) {
        panelAttrObserver?.observe(ancestor, {
          attributes: true,
          attributeFilter: ['hidden'],
        })
      }
    }
  }

  colObserver = new MutationObserver(() => {
    syncTargets()
    onSync()
  })
  panelAttrObserver = new MutationObserver(() => {
    onSync()
  })
  // Watch only shallow children of document.body and the app frame (never subtree: true on body)
  // so streaming markdown tokens never trigger sidebar DOM scans.
  rootObserver = new MutationObserver(() => {
    syncTargets()
    onSync()
  })
  rootObserver.observe(document.body, { childList: true, subtree: false })
  const appFrame = document.querySelector('[data-rightbar-collapsed], [data-rightbar-fullscreen]')
    ?? document.body.firstElementChild
  if (appFrame !== null && appFrame !== document.body) {
    rootObserver.observe(appFrame, { childList: true, subtree: false })
  }
  syncTargets()

  void sessionId
  return () => {
    colObserver.disconnect()
    panelAttrObserver.disconnect()
    rootObserver.disconnect()
  }
}

/**
 * Observe whether the full Right Sidebar is currently expanded for the active Session.
 * Combines live CustomEvent notifications from `ui-sidebar-right` with a scoped DOM observer fallback.
 * @param sessionId - Active Session identifier, or `undefined` before selection.
 * @returns True when the full Right Sidebar is currently open for the Session.
 */
export function useSidebarRightOpen(sessionId: string | undefined): boolean {
  const [open, setOpen] = useState<boolean>(() => readSidebarRightOpenFromDom(sessionId))
  useEffect(() => {
    const syncFromDom = (): void => {
      setOpen(readSidebarRightOpenFromDom(sessionId))
    }
    syncFromDom()
    if (typeof window === 'undefined' || typeof document === 'undefined') return
    const onState = (event: Event): void => {
      const detail = (event as CustomEvent<{ readonly sessionId?: unknown; readonly open?: unknown } | undefined>).detail
      if (detail === undefined || typeof detail.open !== 'boolean') return
      if (sessionId !== undefined && typeof detail.sessionId === 'string' && detail.sessionId !== sessionId) return
      setOpen(detail.open)
    }
    window.addEventListener(AVENLO_SIDEBAR_RIGHT_STATE_EVENT, onState)
    const detachDomObserver = observeSidebarRightDom(sessionId, syncFromDom)
    return () => {
      window.removeEventListener(AVENLO_SIDEBAR_RIGHT_STATE_EVENT, onState)
      detachDomObserver()
    }
  }, [sessionId])
  return open
}
