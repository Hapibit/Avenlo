/**
 * ModelSelect: the composer's named model seat (`conversation.input.model`).
 *
 * Avenlo redesign:
 * - Trigger: clean rounded capsule chip showing model name + current effort
 *   (no resting chevron; shows a spinner while a selection is pending).
 * - Root popover (when the active model exposes reasoning efforts): a compact
 *   272px floating card with the rose-berry active effort headline, a clickable
 *   `Model · Provider ›` subtitle that drills into the provider-grouped model
 *   switcher, and a tactile capsule reasoning slider supporting smooth pointer
 *   dragging, spring-snap stops, tick pulses, and keyboard stepping.
 * - Model switcher pane: back button to return to the slider (when applicable),
 *   fuzzy search above four models, sticky provider headings, keyboard walking
 *   (`↑`/`↓`, `Enter`, `Tab`, `Shift+Tab`, `Escape`), and pending spinners.
 * - Models without reasoning efforts (or unselected sessions) open directly on
 *   the provider-grouped model switcher to avoid an unnecessary extra click.
 */
import { MenuGroup, MenuSurface, observeStickyMenuGroups } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type CSSProperties, type FocusEvent, type KeyboardEvent, type PointerEvent,
} from 'react'
import { createPortal } from 'react-dom'
import clsx from 'clsx'
import type { ModelReasoningEffort, ModelSelection } from '@deepseek-ai/dsh-api-remotes/client'
import {
  IconCheckOutlineRegular, IconChevronLeftOutlineRegular, IconChevronRightOutlineRegular,
  IconCloseFillRegular, IconDataOutlineRegular, IconWarningOutlineRegular,
  Input, rankByName, StateDot, Toast,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { ModelLabelOwner, ModelSelectInjected } from './slots.ts'
import css from './ModelSelect.module.css'
import { orderModelProviders } from './provider-order.ts'

/** Which pane the popover shows: the capsule effort slider or the model switcher. */
type Pane = 'root' | 'model'

/** One dynamic effort stop; undefined preserves the provider default. */
interface EffortChoice {
  key: string
  effort: string | undefined
  label: string
}

/** Unplaced portal card: hidden but laid out at a fixed origin so offsetWidth/offsetHeight are real. */
const MEASURE_STYLE: CSSProperties = { visibility: 'hidden', left: 0, top: 0 }

/** Half the 30px slider thumb diameter; aligns track ends and tick centers. */
const SLIDER_PAD = 15

/**
 * Apply subtle magnetic detent attraction near discrete stops while keeping
 * pointer travel continuous and liquid-smooth (zero abrupt jumps).
 */
function magneticRatio(raw: number, steps: number): number {
  if (steps <= 0) return 1
  const clamped = Math.max(0, Math.min(1, raw))
  const nearest = Math.round(clamped * steps) / steps
  const delta = clamped - nearest
  const half = 0.5 / steps
  const normalized = half > 0 ? Math.max(-1, Math.min(1, delta / half)) : 0
  return Math.max(0, Math.min(1, nearest + delta * (0.76 + 0.24 * normalized * normalized)))
}

/**
 * Render the composer model seat.
 * @param props - owner share (locked) + injected face (shared directory
 * store/verbs) + the standard locale seat.
 * @returns the trigger and, while open, the effort slider / model switcher popover.
 */
export function ModelSelect(
  { locked, available, directory, load, select, t, renderSlot }:
  ModelSelectInjected & Pick<PropsRuntime<'conversation.input.model'>, 'locked'> & PropsLocale<'model'>
    & Omit<PropsRenderSlots<'conversation.input.model.label'>, 'SessionProvider'>,
) {
  const state = useSyncExternalStore(
    fn => directory.subscribe(fn),
    () => directory.getSnapshot(),
  )
  const [open, setOpen] = useState(false)
  const [pane, setPane] = useState<Pane>('root')
  const [query, setQuery] = useState('')
  const [highlightedIndex, setHighlightedIndex] = useState<number | null>(null)
  const [selectionFocus, setSelectionFocus] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [dragIndex, setDragIndex] = useState<number | null>(null)
  const [snapping, setSnapping] = useState(false)
  const [pulsedTick, setPulsedTick] = useState<number | null>(null)
  const [returning, setReturning] = useState(false)
  const [maxBurstSeq, setMaxBurstSeq] = useState(0)
  // The in-menu error strip serves catalog loads (its Retry re-runs the
  // load); a rejected SELECTION announces through the transient toast
  // instead, so the strip renders only while the latest failure-capable
  // action was a load.
  const lastActionRef = useRef<'load' | 'select'>('load')
  const closeOnSelectRef = useRef(true)
  const draggingRef = useRef(false)
  const dragMovedRef = useRef(false)
  const pointerDownXRef = useRef(0)
  const dragIndexRef = useRef<number | null>(null)
  const pendingRatioRef = useRef<number | null>(null)
  const rafIdRef = useRef<number | null>(null)
  const wasMaxRef = useRef(false)
  const pulseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [toast, setToast] = useState<{ seq: number; text: string } | null>(null)
  const toastSeq = useRef(0)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const sliderRef = useRef<HTMLDivElement | null>(null)
  const modelTriggerRef = useRef<HTMLButtonElement | null>(null)
  const searchRef = useRef<HTMLInputElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const groupsRef = useRef<HTMLDivElement | null>(null)
  const [menuLayout, setMenuLayout] = useState<{ style: CSSProperties; placement: 'above' | 'below' } | null>(null)
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([])
  const id = useId()

  const accountProviderName = t('provider.account')
  const groups = useMemo(() => orderModelProviders(state.groups).map(group => ({
    ...group,
    provider: {
      id: group.id,
      name: group.id === 'deepseek-account' ? accountProviderName : group.name,
    },
  })), [state.groups, accountProviderName])
  const choices = useMemo(() => groups.flatMap(group =>
    group.models.map(model => ({
      group,
      model,
      selection: {
        provider: group.id,
        model: model.id,
        ...model.reasoning?.defaultEffort === undefined
          ? {}
          : { reasoningEffort: model.reasoning.defaultEffort },
      } satisfies ModelSelection,
    }))), [groups])
  const showSearch = choices.length > 4
  const filteredGroups = useMemo(() => groups.map(group => ({
    ...group, models: rankByName(group.models, showSearch ? query.trim() : ''),
  })).filter(group => group.models.length > 0), [groups, query, showSearch])
  const visibleModels = useMemo(() => filteredGroups.flatMap(group => group.models.map(model => ({
    provider: group.id, model: model.id,
  }))), [filteredGroups])
  const currentVisibleIndex = visibleModels.findIndex(model =>
    model.provider === state.current?.provider && model.model === state.current.model)
  const activeModelIndex = Math.min(highlightedIndex ?? Math.max(0, currentVisibleIndex), visibleModels.length - 1)
  const selectedIndex = state.current === null
    ? -1
    : choices.findIndex(c => c.selection.provider === state.current?.provider && c.selection.model === state.current.model)
  const currentChoice = choices[selectedIndex]
  const reasoning = currentChoice?.model.reasoning
  const effectiveEffort = state.current?.reasoningEffort ?? reasoning?.defaultEffort
  const effortLabel = currentChoice === undefined
    ? undefined
    : reasoning === undefined
      ? state.retainedEffort
      : effectiveEffort === undefined
        ? t('effort.providerDefault')
        : reasoning.efforts.find(level => level.id === effectiveEffort)?.name ?? effectiveEffort
  const effortChoices = useMemo<readonly EffortChoice[]>(() => reasoning === undefined
    ? []
    : [
      ...reasoning.defaultEffort === undefined
        ? [{ key: 'provider-default', effort: undefined, label: t('effort.providerDefault') }]
        : [],
      ...reasoning.efforts.map((effort: ModelReasoningEffort) => ({
        key: `effort:${effort.id}`,
        effort: effort.id,
        label: effort.name,
      })),
    ], [reasoning, t])
  const hasEffortSlider = currentChoice !== undefined && reasoning !== undefined && effortChoices.length > 0
  const activePane: Pane = pane === 'root' && hasEffortSlider ? 'root' : 'model'
  const { pending } = state
  const busy = pending !== null

  const maxEffortIndex = Math.max(0, effortChoices.length - 1)
  const committedEffortIndex = Math.max(0, effortChoices.findIndex(choice => choice.effort === effectiveEffort))
  const pendingEffortIndex = useMemo(() => {
    if (pending === null || state.current === null) return null
    if (pending.provider !== state.current.provider || pending.model !== state.current.model) return null
    const idx = effortChoices.findIndex(choice => choice.effort === pending.reasoningEffort)
    return idx >= 0 ? idx : null
  }, [pending, state.current, effortChoices])
  const isEffortPending = pendingEffortIndex !== null
  const liveEffortIndex = dragIndex ?? pendingEffortIndex ?? committedEffortIndex
  const liveEffortChoice = effortChoices[liveEffortIndex]
  const isAtMax = hasEffortSlider && maxEffortIndex > 0 && liveEffortIndex === maxEffortIndex
  const settledRatio = maxEffortIndex === 0 ? 1 : liveEffortIndex / maxEffortIndex
  const displayEffortLabel = hasEffortSlider ? (liveEffortChoice?.label ?? effortLabel) : effortLabel

  useEffect(() => {
    if (!open || activePane !== 'root' || !isAtMax) {
      wasMaxRef.current = false
      return
    }
    if (!wasMaxRef.current) {
      wasMaxRef.current = true
      setMaxBurstSeq(seq => seq + 1)
    }
  }, [open, activePane, isAtMax])

  const reload = (): void => {
    lastActionRef.current = 'load'
    load()
  }

  useEffect(() => () => {
    if (pulseTimerRef.current !== null) clearTimeout(pulseTimerRef.current)
    if (rafIdRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafIdRef.current)
    }
  }, [])

  // Keep imperative CSS ratio aligned whenever the settled effort stop changes outside active drag.
  useLayoutEffect(() => {
    if (draggingRef.current) return
    sliderRef.current?.style.setProperty('--r', settledRatio.toFixed(4))
  }, [open, activePane, settledRatio])

  useEffect(() => {
    if (!open) return
    const closeOutside = (event: MouseEvent): void => {
      if (draggingRef.current) return
      // The portaled card is outside the trigger subtree; check both.
      if (rootRef.current?.contains(event.target as Node) === true) return
      if (menuRef.current?.contains(event.target as Node) === true) return
      setOpen(false)
    }
    document.addEventListener('mousedown', closeOutside)
    return () => { document.removeEventListener('mousedown', closeOutside) }
  }, [open])

  useLayoutEffect(() => {
    if (!showSearch) {
      setQuery('')
      setHighlightedIndex(null)
    }
  }, [showSearch])

  // Pane switches unmount the focused control; restore focus inside the popover
  // once placement completes so Chromium does not discard focus on visibility:hidden.
  const paneFocus = useRef<'slider' | 'drill' | 'model-trigger' | null>(null)
  const previousShowSearch = useRef(showSearch)
  const menuPlaced = menuLayout !== null
  useEffect(() => {
    if (!open) {
      previousShowSearch.current = showSearch
      paneFocus.current = null
      return
    }
    if (!menuPlaced) return
    const changedSearchMode = previousShowSearch.current !== showSearch
    previousShowSearch.current = showSearch
    const intent = paneFocus.current ?? (changedSearchMode && activePane === 'model' ? 'drill' : null)
    paneFocus.current = null
    if (intent === null) return
    if (intent === 'slider') {
      sliderRef.current?.focus({ preventScroll: true })
      return
    }
    if (intent === 'model-trigger') {
      ;(modelTriggerRef.current ?? sliderRef.current ?? triggerRef.current)?.focus({ preventScroll: true })
      return
    }
    if (activePane === 'model' && showSearch) {
      searchRef.current?.focus()
      return
    }
    // The checked row is the value in use; a pane without one opens on its
    // first row.
    const checked = menuRef.current?.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]:not([disabled])')
    const target = checked ?? itemRefs.current.find(item => item !== null && !item.disabled)
    // Rows a selection in flight disabled cannot take the keyboard; the
    // trigger does, so the card's keys still reach the menu.
    ;(target ?? triggerRef.current)?.focus()
  }, [open, menuPlaced, activePane, showSearch])

  useEffect(() => {
    const viewport = groupsRef.current
    if (viewport === null) return
    return observeStickyMenuGroups(viewport)
  }, [available, open, activePane, filteredGroups])

  useLayoutEffect(() => {
    if (open && activePane === 'model' && activeModelIndex >= 0) {
      itemRefs.current[activeModelIndex]?.scrollIntoView({ block: 'nearest' })
    }
  }, [open, activePane, activeModelIndex, visibleModels])

  // The portal needs viewport coordinates from the trigger and the menu's
  // measured size before paint. Slot content can resize without parent renders.
  useLayoutEffect(() => {
    if (!available || !open) { setMenuLayout(null); return }
    const place = (): void => {
      /* v8 ignore next 2 -- the trigger ref is attached whenever the menu is open. */
      const rect = triggerRef.current?.getBoundingClientRect()
      if (rect === undefined) return
      const MARGIN = 12
      const lw = menuRef.current?.offsetWidth ?? 0
      const lh = menuRef.current?.offsetHeight ?? 0
      let x = rect.right - lw
      // In the centered Hero empty-state, anchor below the trigger when space permits so the
      // popover floats over empty canvas instead of colliding with the hero heading above.
      const inHero = triggerRef.current?.closest('[data-phase="hero"], [data-content-phase="hero"]') !== null
      const openBelow = inHero && lh > 0 && rect.bottom + 8 + lh <= window.innerHeight - MARGIN
      let y = openBelow ? rect.bottom + 8 : rect.top - 8 - lh
      if (lw > 0) x = Math.min(Math.max(x, MARGIN), window.innerWidth - lw - MARGIN)
      if (lh > 0) y = Math.min(Math.max(y, MARGIN), window.innerHeight - lh - MARGIN)
      setMenuLayout({ style: { left: x, top: y }, placement: openBelow ? 'below' : 'above' })
    }
    place()
    window.addEventListener('scroll', place, true)
    window.addEventListener('resize', place)
    const menu = menuRef.current
    const observer = typeof ResizeObserver !== 'undefined' && menu !== null
      ? new ResizeObserver(place)
      : null
    if (menu !== null) observer?.observe(menu)
    return () => {
      observer?.disconnect()
      window.removeEventListener('scroll', place, true)
      window.removeEventListener('resize', place)
    }
  }, [available, open, activePane, state, query])

  if (!available) return null

  const pulseTick = (index: number): void => {
    if (pulseTimerRef.current !== null) clearTimeout(pulseTimerRef.current)
    setPulsedTick(index)
    pulseTimerRef.current = setTimeout(() => {
      setPulsedTick(null)
      pulseTimerRef.current = null
    }, 180)
  }

  const ratioAt = (clientX: number): number => {
    const rect = sliderRef.current?.getBoundingClientRect()
    if (rect === undefined) return settledRatio
    const usable = rect.width - SLIDER_PAD * 2
    if (usable <= 0) return settledRatio
    return Math.max(0, Math.min(1, (clientX - rect.left - SLIDER_PAD) / usable))
  }

  const flushRatioToDom = (ratio: number): void => {
    pendingRatioRef.current = ratio
    if (typeof requestAnimationFrame !== 'function') {
      sliderRef.current?.style.setProperty('--r', ratio.toFixed(4))
      return
    }
    if (rafIdRef.current !== null) return
    rafIdRef.current = requestAnimationFrame(() => {
      rafIdRef.current = null
      const next = pendingRatioRef.current
      if (next !== null) sliderRef.current?.style.setProperty('--r', next.toFixed(4))
    })
  }

  const cancelPendingRatioFrame = (): void => {
    if (rafIdRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafIdRef.current)
      rafIdRef.current = null
    }
    pendingRatioRef.current = null
  }

  const show = (): void => {
    cancelPendingRatioFrame()
    setSelectionFocus(false)
    setReturning(false)
    setSnapping(false)
    setDragging(false)
    dragIndexRef.current = null
    setDragIndex(null)
    triggerRef.current?.focus()
    setQuery('')
    setHighlightedIndex(null)
    if (hasEffortSlider) {
      paneFocus.current = 'slider'
      setPane('root')
    } else {
      paneFocus.current = 'drill'
      setPane('model')
    }
    setOpen(true)
    reload()
  }

  const changeQuery = (next: string): void => {
    setQuery(next)
    setHighlightedIndex(0)
  }

  const close = (restoreFocus = false): void => {
    cancelPendingRatioFrame()
    draggingRef.current = false
    dragMovedRef.current = false
    dragIndexRef.current = null
    setDragging(false)
    setDragIndex(null)
    setReturning(false)
    setOpen(false)
    setPane('root')
    if (restoreFocus) queueMicrotask(() => { triggerRef.current?.focus() })
  }

  const closeAfterSelection = (): void => {
    setSelectionFocus(true)
    close(true)
  }

  const drillToModels = (): void => {
    setQuery('')
    setHighlightedIndex(null)
    setReturning(false)
    paneFocus.current = 'drill'
    setPane('model')
  }

  /** Leave the model switcher for the effort slider, returning focus to the model subtitle button. */
  const backToEffort = (): void => {
    setReturning(true)
    paneFocus.current = 'model-trigger'
    setPane('root')
  }

  const moveFocus = (offset: number): void => {
    const items = itemRefs.current.filter(item => item !== null)
    if (items.length === 0) return
    const active = items.findIndex(item => item === document.activeElement)
    // Focus outside the rows (the trigger, which keeps it while the menu
    // opens) enters at the end the step comes from: the first row forward,
    // the last row backward.
    const next = active === -1
      ? (offset > 0 ? 0 : items.length - 1)
      : (active + offset + items.length) % items.length
    items[next]?.focus()
  }

  const onRootKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape' && open) {
      event.preventDefault()
      // Escape backs out of the model switcher to the effort slider first, then closes.
      if (activePane === 'model' && hasEffortSlider) backToEffort()
      else close(true)
      return
    }
    if (!open) return
    if (activePane === 'root') {
      if (event.key === 'Tab') {
        const focused = document.activeElement
        if (event.shiftKey) {
          event.preventDefault()
          if (focused === modelTriggerRef.current && sliderRef.current !== null) {
            sliderRef.current.focus()
          } else {
            close(true)
          }
          return
        }
        if (focused === triggerRef.current) {
          event.preventDefault()
          ;(sliderRef.current ?? modelTriggerRef.current)?.focus()
          return
        }
        if (focused === sliderRef.current && modelTriggerRef.current !== null) {
          event.preventDefault()
          modelTriggerRef.current.focus()
          return
        }
        if (modelTriggerRef.current !== null && focused === modelTriggerRef.current) {
          event.preventDefault()
          modelTriggerRef.current.click()
          return
        }
        return
      }
      if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && document.activeElement === triggerRef.current) {
        event.preventDefault()
        ;(event.key === 'ArrowDown' ? sliderRef.current : modelTriggerRef.current)?.focus()
      }
      return
    }
    if (showSearch && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault()
      if (!busy && visibleModels.length > 0) {
        const direction = event.key === 'ArrowDown' ? 1 : -1
        setHighlightedIndex((activeModelIndex + direction + visibleModels.length) % visibleModels.length)
        searchRef.current?.focus()
      }
      return
    }
    if (showSearch && event.target instanceof HTMLInputElement
      && (event.key === 'Enter' || (event.key === 'Tab' && !event.shiftKey))) {
      if (event.key === 'Tab' && visibleModels.length === 0) return
      event.preventDefault()
      const highlighted = visibleModels[activeModelIndex]
      if (!busy && highlighted !== undefined) choose(highlighted)
      return
    }
    // Tab settles like Enter and Shift+Tab leaves like Escape, so the menu's
    // keys mean what they mean in the composer. Both are consumed: the card
    // keeps the browser's focus traversal out while it is open.
    if (event.key === 'Tab') {
      if (event.shiftKey) {
        event.preventDefault()
        if (hasEffortSlider) backToEffort()
        else close(true)
        return
      }
      // Settling activates the row the keyboard is on; with focus still on the
      // trigger, Tab enters the menu at the value in use instead. Any other
      // control inside the card (a retry or back button) keeps the browser's
      // traversal, so the keystroke stays unconsumed there.
      const focused = document.activeElement
      const rows = itemRefs.current.filter((item): item is HTMLButtonElement => item !== null)
      if (focused instanceof HTMLButtonElement && rows.includes(focused)) {
        event.preventDefault()
        focused.click()
        return
      }
      if (focused !== triggerRef.current) return
      event.preventDefault()
      if (showSearch) {
        setHighlightedIndex(null)
        searchRef.current?.focus()
        return
      }
      const checked = menuRef.current?.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]:not([disabled])')
      ;(checked ?? rows.find(item => !item.disabled))?.focus()
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      moveFocus(event.key === 'ArrowDown' ? 1 : -1)
    }
  }

  const onBlur = (event: FocusEvent<HTMLDivElement>): void => {
    if (draggingRef.current) return
    if (event.relatedTarget instanceof Node && (
      rootRef.current?.contains(event.relatedTarget) === true
      || menuRef.current?.contains(event.relatedTarget) === true
    )) return
    close()
  }

  const settleSelection = (result: Awaited<ReturnType<ModelSelectInjected['select']>>): void => {
    if (result === undefined) return
    if (result.ok) {
      if (closeOnSelectRef.current && rootRef.current !== null) closeAfterSelection()
      return
    }
    const { error } = result
    toastSeq.current += 1
    setToast({
      seq: toastSeq.current,
      text: error.code === 'session/writer-held'
        ? t('error.sessionInUse')
        : t('error.action', { message: `${error.code}: ${error.message}` }),
    })
  }

  const submit = (selection: ModelSelection, closeOnSuccess: boolean): void => {
    lastActionRef.current = 'select'
    closeOnSelectRef.current = closeOnSuccess
    if (closeOnSuccess) {
      // Disabled option rows cannot retain focus while a selection is pending.
      setSelectionFocus(true)
      triggerRef.current?.focus()
    }
    void select(selection).then(settleSelection)
  }

  const choose = (selection: ModelSelection): void => {
    if (state.current?.provider === selection.provider && state.current.model === selection.model) {
      closeAfterSelection()
      return
    }
    submit(selection, true)
  }

  const chooseEffort = (effort: string | undefined): void => {
    if (state.current === null || effectiveEffort === effort) return
    const selection: ModelSelection = {
      provider: state.current.provider,
      model: state.current.model,
      ...effort === undefined ? {} : { reasoningEffort: effort },
    }
    submit(selection, false)
  }

  const onSliderPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    if (busy || effortChoices.length === 0) return
    event.preventDefault()
    sliderRef.current?.focus({ preventScroll: true })
    draggingRef.current = true
    dragMovedRef.current = false
    pointerDownXRef.current = event.clientX
    try { event.currentTarget.setPointerCapture(event.pointerId) } catch { /* synthetic events */ }
    const rawRatio = maxEffortIndex === 0 ? 1 : ratioAt(event.clientX)
    const nextIndex = Math.round(rawRatio * maxEffortIndex)
    const targetRatio = magneticRatio(rawRatio, maxEffortIndex)
    setSnapping(true)
    setDragging(true)
    sliderRef.current?.style.setProperty('--r', targetRatio.toFixed(4))
    dragIndexRef.current = nextIndex
    setDragIndex(nextIndex)
    if (nextIndex !== liveEffortIndex) pulseTick(nextIndex)
  }

  const onSliderPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    if (!draggingRef.current) return
    if (!dragMovedRef.current && Math.abs(event.clientX - pointerDownXRef.current) >= 2) {
      dragMovedRef.current = true
      setSnapping(false)
    }
    const rawRatio = maxEffortIndex === 0 ? 1 : ratioAt(event.clientX)
    const nextRatio = magneticRatio(rawRatio, maxEffortIndex)
    const nextIndex = Math.round(rawRatio * maxEffortIndex)
    flushRatioToDom(nextRatio)
    if (dragIndexRef.current !== nextIndex) {
      dragIndexRef.current = nextIndex
      pulseTick(nextIndex)
      setDragIndex(nextIndex)
    }
  }

  const finishSliderDrag = (event: PointerEvent<HTMLDivElement>): void => {
    if (!draggingRef.current) return
    cancelPendingRatioFrame()
    draggingRef.current = false
    dragMovedRef.current = false
    const rawRatio = maxEffortIndex === 0 ? 1 : ratioAt(event.clientX)
    const targetIndex = Math.round(rawRatio * maxEffortIndex)
    const snapped = maxEffortIndex === 0 ? 1 : targetIndex / maxEffortIndex
    setSnapping(true)
    setDragging(false)
    sliderRef.current?.style.setProperty('--r', snapped.toFixed(4))
    dragIndexRef.current = null
    setDragIndex(null)
    const target = effortChoices[targetIndex]
    if (target !== undefined) chooseEffort(target.effort)
  }

  const onSliderKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (busy || effortChoices.length === 0) return
    if (event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
      closeAfterSelection()
      return
    }
    const keyMap: Partial<Record<string, number>> = {
      ArrowLeft: liveEffortIndex - 1,
      ArrowDown: liveEffortIndex - 1,
      ArrowRight: liveEffortIndex + 1,
      ArrowUp: liveEffortIndex + 1,
      Home: 0,
      End: maxEffortIndex,
    }
    const mapped = keyMap[event.key]
    if (mapped === undefined) return
    event.preventDefault()
    event.stopPropagation()
    const nextIndex = Math.max(0, Math.min(maxEffortIndex, mapped))
    setSnapping(true)
    if (nextIndex !== liveEffortIndex) pulseTick(nextIndex)
    const target = effortChoices[nextIndex]
    if (target !== undefined) chooseEffort(target.effort)
  }

  const waiting = currentChoice === undefined && state.status === 'loading'
  const modelLabel = waiting
    ? t('trigger.loading')
    : currentChoice?.model.name
      ?? t('trigger.fallback')
  const triggerLabel = displayEffortLabel === undefined ? modelLabel : `${modelLabel} · ${displayEffortLabel}`
  const triggerAria = waiting
    ? t('trigger.loading')
    : currentChoice === undefined
      ? t('trigger.selectAria')
      : displayEffortLabel === undefined
        ? t('trigger.aria', { model: modelLabel })
        : t('trigger.ariaEffort', { model: modelLabel, effort: displayEffortLabel })
  const renderModelLabel = (
    provider: ModelLabelOwner['provider'], model: ModelLabelOwner['model'],
    placement: ModelLabelOwner['placement'], selected: boolean,
  ) => (
    <span data-provider-id={provider.id} data-model-id={model.id}>
      {renderSlot('conversation.input.model.label', {
        provider, model, placement, selected,
      }, { fallback: model.name })}
    </span>
  )
  let itemIndex = 0
  let modelIndex = 0
  const itemRef = () => {
    const at = itemIndex++
    return (node: HTMLButtonElement | null) => { itemRefs.current[at] = node }
  }

  const sliderStyle = { '--r': settledRatio.toFixed(4) } as CSSProperties

  return (
    <div
      ref={rootRef}
      className={css.root}
      onKeyDown={onRootKeyDown}
      onBlur={onBlur}
      onMouseDown={(event) => {
        // WebKit blurs a focused row before click unless the button's mousedown keeps focus.
        if (event.target instanceof Element && event.target.closest('button') !== null) event.preventDefault()
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        className={clsx(css.trigger, open && css.triggerOpen)}
        aria-label={triggerAria}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? `${id}-menu` : undefined}
        title={triggerLabel}
        aria-busy={busy}
        data-selection-focus={selectionFocus ? '' : undefined}
        onBlur={() => { setSelectionFocus(false) }}
        disabled={locked}
        onClick={() => {
          if (open) {
            close(true)
          } else {
            show()
          }
        }}
      >
        <IconDataOutlineRegular className={css.triggerIcon} size={16} />
        <span className={css.triggerLabel}>
          {currentChoice === undefined ? modelLabel : renderModelLabel(currentChoice.group.provider, currentChoice.model, 'trigger', true)}
        </span>
        {displayEffortLabel !== undefined && <span className={css.triggerEffort}>{displayEffortLabel}</span>}
        {busy && <StateDot state="ongoing" />}
      </button>

      {/* Portaled to body (Menu primitive's portal mode) so the sidebar and
          column overflow clips cannot crop the card; synthetic events still
          bubble through this React subtree, keeping onKeyDown/onBlur live. */}
      {open && createPortal(
        <MenuSurface
          ref={menuRef}
          id={`${id}-menu`}
          className={clsx(
            css.menu,
            activePane === 'root' ? css.menuSlider : css.menuModels,
            menuLayout?.placement === 'below' && css.menuBelow,
          )}
          style={menuLayout?.style ?? MEASURE_STYLE}
          role={activePane === 'model' ? 'group' : 'menu'}
          aria-label={t('menu.aria')}
          aria-busy={state.status === 'loading' || busy}
        >
          {activePane === 'root' && currentChoice !== undefined && (
            <div className={clsx(css.effortMain, returning && css.effortMainBack)}>
              {state.error !== null && lastActionRef.current === 'load' && (
                <div className={css.error}>
                  <span>{t('error.action', { message: state.error })}</span>
                  <button type="button" className={css.retry} onClick={reload}>{t('retry')}</button>
                </div>
              )}
              <div className={css.effortHead}>
                <span className={css.effortEyebrow} aria-hidden="true">{t('menu.effort')}</span>
                <span className={css.effortNowRow}>
                  <span
                    key={isAtMax ? `max-${maxBurstSeq}` : 'normal'}
                    className={clsx(css.effortNow, isAtMax && css.effortNowMax)}
                  >
                    {displayEffortLabel}
                  </span>
                  {isEffortPending && <StateDot state="ongoing" />}
                </span>
                <button
                  ref={modelTriggerRef}
                  type="button"
                  role="menuitem"
                  className={css.effortModel}
                  aria-haspopup="menu"
                  aria-expanded={false}
                  title={t('menu.switchModel')}
                  onClick={drillToModels}
                >
                  <span className={css.effortModelName}>
                    {renderModelLabel(currentChoice.group.provider, currentChoice.model, 'menu', true)}
                  </span>
                  <span className={css.effortModelSep} aria-hidden="true">·</span>
                  <span className={css.effortModelGroup}>{currentChoice.group.provider.name}</span>
                  <IconChevronRightOutlineRegular className={css.effortModelChevron} />
                </button>
              </div>
              <div
                ref={sliderRef}
                role="slider"
                tabIndex={0}
                className={clsx(
                  css.effortSlider,
                  snapping && css.effortSliderSnapping,
                  dragging && css.effortSliderDragging,
                  isAtMax && css.effortSliderMax,
                  busy && css.effortSliderBusy,
                )}
                data-max-effort={isAtMax ? '' : undefined}
                style={dragging ? undefined : sliderStyle}
                aria-label={t('menu.effort')}
                aria-valuemin={0}
                aria-valuemax={maxEffortIndex}
                aria-valuenow={liveEffortIndex}
                aria-valuetext={liveEffortChoice?.label ?? displayEffortLabel}
                aria-disabled={busy || undefined}
                onPointerDown={onSliderPointerDown}
                onPointerMove={onSliderPointerMove}
                onPointerUp={finishSliderDrag}
                onPointerCancel={finishSliderDrag}
                onKeyDown={onSliderKeyDown}
              >
                <div className={css.effortSliderInner}>
                  <div className={css.effortTrack}>
                    <div className={clsx(css.effortFill, isAtMax && css.effortFillMax)} />
                  </div>
                  {effortChoices.map((choice, index) => {
                    const pos = maxEffortIndex === 0 ? 1 : index / maxEffortIndex
                    const tickStyle = {
                      left: `calc(15px + (100% - 30px) * ${pos})`,
                      '--tick-i': String(index),
                    } as CSSProperties
                    return (
                      <i
                        key={choice.key}
                        aria-hidden="true"
                        className={clsx(
                          css.effortTick,
                          index <= liveEffortIndex && css.effortTickOn,
                          pulsedTick === index && css.effortTickPulse,
                        )}
                        style={tickStyle}
                      />
                    )
                  })}
                  {isAtMax && maxBurstSeq > 0 && (
                    <div key={`burst-${maxBurstSeq}`} className={css.maxBurst} aria-hidden="true">
                      <span className={css.maxShockwave} />
                      <span className={css.maxShockwaveOuter} />
                      <span className={clsx(css.maxSpark, css.maxSpark1)} />
                      <span className={clsx(css.maxSpark, css.maxSpark2)} />
                      <span className={clsx(css.maxSpark, css.maxSpark3)} />
                      <span className={clsx(css.maxSpark, css.maxSpark4)} />
                      <span className={clsx(css.maxSpark, css.maxSpark5)} />
                      <span className={clsx(css.maxSpark, css.maxSpark6)} />
                    </div>
                  )}
                  <div className={clsx(css.effortThumb, dragging && css.effortThumbActive, isAtMax && css.effortThumbMax)} />
                </div>
              </div>
              <div className={css.effortTickLabels} aria-hidden="true">
                {effortChoices.map((choice, index) => {
                  const pos = maxEffortIndex === 0 ? 0.5 : index / maxEffortIndex
                  const isEdgeStart = index === 0 && maxEffortIndex > 0
                  const isEdgeEnd = index === maxEffortIndex && maxEffortIndex > 0
                  const labelStyle: CSSProperties | undefined = isEdgeStart || isEdgeEnd
                    ? undefined
                    : maxEffortIndex === 0
                      ? { left: '50%' }
                      : { left: `calc(15px + (100% - 30px) * ${pos})` }
                  return (
                    <button
                      key={choice.key}
                      type="button"
                      tabIndex={-1}
                      disabled={busy}
                      className={clsx(
                        css.effortTickLabel,
                        index === liveEffortIndex && css.effortTickLabelActive,
                        isEdgeStart && css.effortTickLabelStart,
                        isEdgeEnd && css.effortTickLabelEnd,
                      )}
                      style={labelStyle}
                      onClick={() => {
                        if (busy) return
                        setSnapping(true)
                        if (index !== liveEffortIndex) pulseTick(index)
                        chooseEffort(choice.effort)
                        sliderRef.current?.focus({ preventScroll: true })
                      }}
                    >
                      {choice.label}
                    </button>
                  )
                })}
              </div>
            </div>
          )}

          {activePane === 'model' && (
            <div className={clsx(css.modelPane, hasEffortSlider && css.modelPaneAnimated)}>
              {hasEffortSlider && (
                <div className={css.modelHead}>
                  <button
                    type="button"
                    className={css.modelBack}
                    aria-label={t('menu.backToEffort')}
                    onClick={backToEffort}
                  >
                    <IconChevronLeftOutlineRegular size={14} />
                  </button>
                  <span>{t('menu.model')}</span>
                </div>
              )}
              {showSearch && <div className={css.searchRow}>
                <Input
                  ref={searchRef}
                  className={clsx(css.search, query !== '' && css.searchWithQuery)}
                  type="text"
                  role="searchbox"
                  aria-label={t('search.placeholder')}
                  aria-controls={`${id}-models`}
                  aria-activedescendant={activeModelIndex < 0 ? undefined : `${id}-model-${activeModelIndex}`}
                  placeholder={t('search.placeholder')}
                  value={query}
                  readOnly={busy}
                  onChange={(event) => { changeQuery(event.target.value) }}
                />
                {query !== '' && (
                  <button
                    type="button"
                    className={css.searchClear}
                    aria-label={t('search.clear')}
                    disabled={busy}
                    onClick={() => {
                      changeQuery('')
                      searchRef.current?.focus()
                    }}
                  >
                    <IconCloseFillRegular />
                  </button>
                )}
              </div>}
              {state.status === 'loading' && (
                <div className={css.status}>{t('status.loading')}</div>
              )}
              {state.error !== null && lastActionRef.current === 'load' && (
                <div className={css.error}>
                  <span>{t('error.action', { message: state.error })}</span>
                  <button type="button" className={css.retry} onClick={reload}>{t('retry')}</button>
                </div>
              )}
              {state.failures.map(failure => (
                <div className={css.warning} key={failure.id}>
                  <span>{t('warning.groupLoad', { name: failure.id === 'deepseek-account' ? t('provider.account') : failure.name, message: failure.message })}</span>
                  <button type="button" className={css.retry} onClick={reload}>{t('retry')}</button>
                </div>
              ))}
              <div
                ref={groupsRef}
                id={`${id}-models`}
                className={clsx(css.groups, 'scrollable')}
                role="menu"
                aria-label={t('menu.model')}
                hidden={filteredGroups.length === 0}
              >
                {filteredGroups.map((group) => {
                  return (
                    <MenuGroup key={group.id} label={group.provider.name}>
                      {group.models.map((model) => {
                        const index = modelIndex++
                        const selected = state.current?.provider === group.id && state.current.model === model.id
                        return (
                          <button
                            ref={itemRef()}
                            type="button"
                            role="menuitemradio"
                            aria-checked={selected}
                            id={`${id}-model-${index}`}
                            tabIndex={showSearch ? -1 : 0}
                            onFocus={() => { setHighlightedIndex(index) }}
                            data-highlighted={index === activeModelIndex ? '' : undefined}
                            className={clsx(
                              css.option, css.modelOption, selected && css.selected, index === activeModelIndex && css.optionActive,
                            )}
                            onMouseMove={busy || index === activeModelIndex ? undefined : () => {
                              if (showSearch) setHighlightedIndex(index)
                              else itemRefs.current[index]?.focus()
                            }}
                            key={model.id}
                            title={model.name}
                            disabled={busy}
                            onClick={() => { choose({ provider: group.id, model: model.id }) }}
                          >
                            <span className={css.optionCopy}>
                              <span className={css.modelName}>{renderModelLabel(group.provider, model, 'option', selected)}</span>
                            </span>
                            <span className={css.check}>
                              {pending?.provider === group.id && pending.model === model.id
                                ? <StateDot state="ongoing" />
                                : selected ? <IconCheckOutlineRegular /> : null}
                            </span>
                          </button>
                        )
                      })}
                    </MenuGroup>
                  )
                })}
              </div>
              {state.status === 'ready' && filteredGroups.length === 0 && (
                <div className={css.empty} role="status">{t(choices.length === 0 ? 'empty.models' : 'search.empty')}</div>
              )}
            </div>
          )}
        </MenuSurface>,
        document.body,
      )}
      {toast !== null && (
        <Toast
          key={toast.seq}
          text={toast.text}
          icon={<IconWarningOutlineRegular />}
          anchor={rootRef.current?.closest<HTMLElement>('[data-composer-card]') ?? null}
          onDone={() => { setToast(null) }}
        />
      )}
    </div>
  )
}
