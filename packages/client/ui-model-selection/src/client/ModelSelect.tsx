/**
 * Shares the Session's model directory with `/model` in a compact two-layer card:
 * - Root pane (when the active model exposes reasoning efforts): a compact
 *   floating effort slider card with the active effort headline, a clickable
 *   `Model · Provider ›` pill that drills into the provider-grouped model
 *   switcher, the tactile capsule reasoning slider, and optional session rows
 *   contributed to `conversation.input.model.options`.
 * - Model switcher pane (opened via the model pill, or directly when no model
 *   or no reasoning effort list is active): back button when applicable, search
 *   above four models, sticky provider headings, clean single-line rows (no
 *   multi-line descriptions, zero vendor icons), checkmarks and pending dots.
 * - Detail pane: plugin-owned content rendered via `conversation.input.model.pane`.
 * @see [Model and effort](../../README.md#model-and-effort)
 */
import { MenuGroup, MenuSurface, observeStickyMenuGroups } from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type ChangeEvent, type CSSProperties, type FocusEvent, type KeyboardEvent,
} from 'react'
import clsx from 'clsx'
import type {} from '@deepseek-ai/dsh-agent-team/client'
import type { ModelSelection } from '@deepseek-ai/dsh-api-remotes/client'
import type { ModelReasoningEffort } from '@deepseek-ai/dsh-api-settings-controller/types'
import {
  focusWithoutRing, IconCheckOutlineRegular, IconChevronLeftOutlineRegular, IconChevronRightOutlineRegular,
  IconCloseFillRegular, IconDataOutlineRegular, IconWarningOutlineRegular,
  Input, StateDot, Toast,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
// Type-only: the `useMobile` standard prop merge.
import type {} from '@deepseek-ai/dsh-client-ui-responsive/client'
import { TextSearchIndex } from '@deepseek-ai/dsh-util-text-search'
import { EffortSlider, type EffortChoice } from './EffortSlider.tsx'
import type { ModelLabelOwner, ModelMenuControls, ModelMenuPaneRef, ModelSelectInjected } from './slots.ts'
import { pickerGroups } from './provider-order.ts'
import css from './ModelSelect.module.css'

/** Which pane the popover displays: compact effort slider, provider-grouped model switcher, or plugin detail page. */
type Pane =
  | { kind: 'root' }
  | { kind: 'model' }
  | { kind: 'detail'; pane: ModelMenuPaneRef; returnTo: 'root' | 'model' }

const ROOT_PANE: Pane = { kind: 'root' }
const MODEL_PANE: Pane = { kind: 'model' }

/**
 * Render the composer model seat.
 * @param props - Composer lock, Session hooks, model directory, menu slots and locale.
 * @returns the capsule trigger and, while open, the two-layer effort/model card.
 */
export function ModelSelect(
  { locked, available, directory, load, select, t, renderSlot, useProjection, useMobile, useDocumentPortal }:
  ModelSelectInjected & PropsLocale<'model'>
    & Pick<PropsRuntime<'conversation.input.model'>, 'locked' | 'useProjection' | 'useMobile' | 'useDocumentPortal'>
    & Omit<PropsRenderSlots<'conversation.input.model.label' | 'conversation.input.model.teamIcon' | 'conversation.input.model.options' | 'conversation.input.model.pane'>, 'SessionProvider'>,
) {
  const state = useSyncExternalStore(
    fn => directory.subscribe(fn),
    () => directory.getSnapshot(),
  )
  const teamEnabled = useProjection('agentTeam', team => team?.enabled === true)
  const mobile = useMobile()
  const Portal = useDocumentPortal()
  const [open, setOpen] = useState(false)
  const [pane, setPane] = useState<Pane>(ROOT_PANE)
  const [query, setQuery] = useState('')
  const [highlightedIndex, setHighlightedIndex] = useState<number | null>(null)
  const [selectionFocus, setSelectionFocus] = useState(false)
  const [returning, setReturning] = useState(false)
  const [menuBelow, setMenuBelow] = useState(false)
  const [effortPreview, setEffortPreview] = useState<{ label: string; isMax: boolean } | null>(null)
  const [effortRevertSeq, setEffortRevertSeq] = useState(0)
  // The in-menu error strip serves catalog loads (its Retry re-runs the
  // load); a rejected SELECTION announces through the transient toast
  // instead, so the strip renders only while the latest failure-capable
  // action was a load.
  const lastActionRef = useRef<'load' | 'select'>('load')
  const draggingRef = useRef(false)
  const [toast, setToast] = useState<{ seq: number; text: string } | null>(null)
  const toastSeq = useRef(0)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const modelTriggerRef = useRef<HTMLButtonElement | null>(null)
  const searchRef = useRef<HTMLInputElement | null>(null)
  const sliderRef = useRef<HTMLDivElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const groupsRef = useRef<HTMLDivElement | null>(null)
  const optionsRef = useRef<HTMLDivElement | null>(null)
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([])
  const id = useId()
  const anchorStyle: CSSProperties & Record<'--dsh-model-anchor', string> = {
    '--dsh-model-anchor': `--dsh-model-${id.replace(/[^\w-]/g, '')}`,
  }

  const accountProviderName = t('provider.account')
  const groups = useMemo(() => pickerGroups(state.groups, accountProviderName).map(group => ({
    ...group, provider: { id: group.id, name: group.name },
  })), [state.groups, accountProviderName])
  const choices = useMemo(() => groups.flatMap(group => group.models.map(model => ({ group, model }))), [groups])
  const showSearch = choices.length > 4
  const groupIndexes = useMemo(() => groups.map(group => ({
    group, index: new TextSearchIndex(group.models, model => ({ fuzzy: [model.name, model.id], substring: [model.description] })),
  })), [groups])
  const filteredGroups = useMemo(() => groupIndexes.map(({ group, index }) => ({
    ...group, models: index.search(showSearch ? query : ''),
  })).filter(group => group.models.length > 0), [groupIndexes, query, showSearch])
  const visibleModels = useMemo(() => filteredGroups.flatMap(group => group.models.map(model => ({
    provider: group.id, model: model.id,
  }))), [filteredGroups])
  const currentVisibleIndex = visibleModels.findIndex(model =>
    model.provider === state.current?.provider && model.model === state.current.model)
  const activeModelIndex = Math.min(highlightedIndex ?? Math.max(0, currentVisibleIndex), visibleModels.length - 1)
  const selectedIndex = state.current === null
    ? -1
    : choices.findIndex(c => c.group.id === state.current?.provider && c.model.id === state.current.model)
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
  const effortChoices = useMemo<readonly EffortChoice[]>(() => {
    if (reasoning === undefined || reasoning.efforts.length === 0) return []
    return [
      ...reasoning.defaultEffort === undefined
        ? [{ key: 'provider-default', effort: undefined, label: t('effort.providerDefault') }]
        : [],
      ...reasoning.efforts.map((effort: ModelReasoningEffort) => ({
        key: `effort:${effort.id}`,
        effort: effort.id,
        label: effort.name,
      })),
    ]
  }, [reasoning, t])
  const { pending } = state
  const busy = pending !== null
  const hasEffortSlider = currentChoice !== undefined && reasoning !== undefined && effortChoices.length > 0
  const activePane: 'root' | 'model' | 'detail' = pane.kind === 'detail'
    ? 'detail'
    : pane.kind === 'root' && hasEffortSlider ? 'root' : 'model'
  const committedEffortIndex = effortChoices.findIndex(choice => choice.effort === effectiveEffort)
  const pendingEffortIndex = useMemo(() => {
    if (pending === null || state.current === null) return null
    if (pending.provider !== state.current.provider || pending.model !== state.current.model) return null
    const idx = effortChoices.findIndex(choice => choice.effort === pending.reasoningEffort)
    return idx >= 0 ? idx : null
  }, [pending, state.current, effortChoices])
  const isEffortPending = pendingEffortIndex !== null
  const activeEffortIndex = pendingEffortIndex ?? committedEffortIndex
  const committedIsMax = effortChoices.length > 1 && activeEffortIndex === effortChoices.length - 1
  const displayEffortLabel = hasEffortSlider
    ? (effortPreview?.label ?? (activeEffortIndex >= 0 ? effortChoices[activeEffortIndex]?.label : undefined) ?? effortLabel)
    : effortLabel
  const displayEffortIsMax = hasEffortSlider && (effortPreview?.isMax ?? committedIsMax)

  const reload = (): void => {
    lastActionRef.current = 'load'
    load()
  }

  useEffect(() => {
    if (!open) return
    const closeOutside = (event: MouseEvent): void => {
      if (draggingRef.current) return
      // The portaled card is outside the trigger subtree; check both.
      if (rootRef.current?.contains(event.target as Node) === true) return
      if (menuRef.current?.contains(event.target as Node) === true) return
      setOpen(false)
    }
    // WebKit touch taps on non-clickable areas dispatch pointerdown without mousedown.
    document.addEventListener('pointerdown', closeOutside)
    document.addEventListener('mousedown', closeOutside)
    return () => {
      document.removeEventListener('pointerdown', closeOutside)
      document.removeEventListener('mousedown', closeOutside)
    }
  }, [open])

  useLayoutEffect(() => {
    if (!showSearch) {
      setQuery('')
      setHighlightedIndex(null)
    }
  }, [showSearch])

  // Pane switches unmount the focused control; restore focus inside the card so
  // keyboard navigation remains available.
  const paneFocus = useRef<'slider' | 'model-trigger' | 'open' | ModelMenuPaneRef | null>(null)
  const previousShowSearch = useRef(showSearch)
  useEffect(() => {
    const changedSearchMode = previousShowSearch.current !== showSearch
    previousShowSearch.current = showSearch
    const intent = paneFocus.current ?? (changedSearchMode && activePane === 'model' ? 'open' : null)
    paneFocus.current = null
    if (!open || intent === null) return
    if (intent === 'slider') {
      ;(sliderRef.current ?? modelTriggerRef.current ?? triggerRef.current)?.focus({ preventScroll: true })
      return
    }
    if (intent === 'model-trigger') {
      ;(modelTriggerRef.current ?? sliderRef.current ?? triggerRef.current)?.focus({ preventScroll: true })
      return
    }
    if (intent === 'open') {
      if (activePane === 'detail') {
        if (menuRef.current?.contains(document.activeElement) !== true) (menuRef.current ?? triggerRef.current)?.focus()
        return
      }
      if (activePane === 'root') {
        ;(sliderRef.current ?? modelTriggerRef.current ?? triggerRef.current)?.focus({ preventScroll: true })
        return
      }
      if (showSearch && !mobile) {
        searchRef.current?.focus()
        return
      }
      const checked = menuRef.current?.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]:not([disabled])')
      const target = checked ?? itemRefs.current.find(item => item !== null && !item.disabled)
      ;(target ?? triggerRef.current)?.focus()
      return
    }
    const cell = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[data-model-menu-pane]') ?? [])
      .find(button => button.dataset.modelMenuPane === intent.key)
    ;(cell !== undefined && !cell.disabled ? cell : triggerRef.current)?.focus()
  }, [open, pane, activePane, showSearch, mobile])

  useEffect(() => {
    const viewport = groupsRef.current
    if (viewport === null) return
    return observeStickyMenuGroups(viewport)
  }, [available, open, activePane, filteredGroups])

  useLayoutEffect(() => {
    if (open && activePane === 'model' && activeModelIndex >= 0) {
      const target = itemRefs.current[activeModelIndex]
      if (typeof target?.scrollIntoView === 'function') target.scrollIntoView({ block: 'nearest' })
    }
  }, [open, activePane, activeModelIndex, visibleModels])

  const changeQuery = useCallback((next: string): void => {
    setQuery(next)
    setHighlightedIndex(0)
  }, [])
  const updateQuery = useCallback((event: ChangeEvent<HTMLInputElement>): void => {
    changeQuery(event.target.value)
  }, [changeQuery])
  const dismissToast = useCallback((): void => { setToast(null) }, [])
  const close = useCallback((restoreFocus = false): void => {
    draggingRef.current = false
    setEffortPreview(null)
    setReturning(false)
    setMenuBelow(false)
    setOpen(false)
    setPane(ROOT_PANE)
    if (restoreFocus) queueMicrotask(() => {
      if (triggerRef.current !== null) focusWithoutRing(triggerRef.current)
    })
  }, [])
  const closeAfterSelection = useCallback((): void => {
    setSelectionFocus(true)
    close(true)
  }, [close])
  const settleSelection = useCallback((
    result: Awaited<ReturnType<ModelSelectInjected['select']>>,
    closeOnSuccess: boolean,
  ): void => {
    if (result === undefined) {
      if (!closeOnSuccess) setEffortRevertSeq(seq => seq + 1)
      return
    }
    if (result.ok) {
      if (closeOnSuccess && rootRef.current !== null) closeAfterSelection()
      return
    }
    if (!closeOnSuccess) setEffortRevertSeq(seq => seq + 1)
    const { error } = result
    toastSeq.current += 1
    setToast({
      seq: toastSeq.current,
      text: error.code === 'session/writer-held'
        ? t('error.sessionInUse')
        : t('error.action', { message: `${error.code}: ${error.message}` }),
    })
  }, [closeAfterSelection, t])
  const submit = useCallback((selection: ModelSelection, closeOnSuccess: boolean): void => {
    lastActionRef.current = 'select'
    if (closeOnSuccess) {
      // Disabled option rows cannot retain focus while a selection is pending.
      setSelectionFocus(true)
      if (triggerRef.current !== null) focusWithoutRing(triggerRef.current)
    }
    void select(selection).then(
      (result) => { settleSelection(result, closeOnSuccess) },
      (error: unknown) => {
        if (!closeOnSuccess) setEffortRevertSeq(seq => seq + 1)
        toastSeq.current += 1
        const message = error instanceof Error ? error.message : String(error)
        setToast({
          seq: toastSeq.current,
          text: t('error.action', { message }),
        })
      },
    )
  }, [select, settleSelection, t])
  const chooseEffort = useCallback((effort: string | undefined): void => {
    if (state.current === null || effectiveEffort === effort) return
    const selection: ModelSelection = {
      provider: state.current.provider,
      model: state.current.model,
      ...effort === undefined ? {} : { reasoningEffort: effort },
    }
    submit(selection, false)
  }, [state.current, effectiveEffort, submit])

  if (!available) return null

  const show = (): void => {
    setSelectionFocus(false)
    setEffortPreview(null)
    setReturning(false)
    // In the centered Hero empty-state, anchor below the trigger when space
    // permits so the popover floats over empty canvas instead of colliding
    // with the hero heading above; CSS flips it back above when constrained.
    setMenuBelow(triggerRef.current?.closest('[data-phase="hero"], [data-content-phase="hero"]') != null)
    if (triggerRef.current !== null) focusWithoutRing(triggerRef.current)
    setQuery('')
    setHighlightedIndex(null)
    if (hasEffortSlider) {
      paneFocus.current = 'slider'
      setPane(ROOT_PANE)
    } else {
      paneFocus.current = 'open'
      setPane(MODEL_PANE)
    }
    setOpen(true)
    reload()
  }

  const drillToModels = (): void => {
    setEffortPreview(null)
    setQuery('')
    setHighlightedIndex(null)
    setReturning(false)
    paneFocus.current = 'open'
    setPane(MODEL_PANE)
  }

  const backToEffort = (): void => {
    setEffortPreview(null)
    setReturning(true)
    paneFocus.current = 'model-trigger'
    setPane(ROOT_PANE)
  }

  const openDetail = (detailPane: ModelMenuPaneRef): void => {
    setEffortPreview(null)
    paneFocus.current = 'open'
    setPane({ kind: 'detail', pane: detailPane, returnTo: activePane === 'root' ? 'root' : 'model' })
  }

  const backFromDetail = (detailPane: ModelMenuPaneRef, returnTo: 'root' | 'model'): void => {
    setEffortPreview(null)
    paneFocus.current = detailPane
    setPane(returnTo === 'root' && hasEffortSlider ? ROOT_PANE : MODEL_PANE)
  }

  const controls: ModelMenuControls = {
    locked: locked || busy,
    dismiss: () => {
      close()
      if (triggerRef.current !== null) focusWithoutRing(triggerRef.current)
    },
    reportFailure: (message) => { setToast({ seq: ++toastSeq.current, text: message }) },
  }

  const optionRows = (): HTMLButtonElement[] => Array.from(optionsRef.current?.querySelectorAll<HTMLButtonElement>(
    'button[role="menuitem"]:not([disabled]), button[role="menuitemradio"]:not([disabled]), button[role="switch"]:not([disabled])',
  ) ?? [])

  const menuRows = (): HTMLButtonElement[] => Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>(
    'button[role="menuitem"]:not([disabled]), button[role="menuitemradio"]:not([disabled]), button[role="switch"]:not([disabled])',
  ) ?? [])

  const moveFocus = (offset: number): void => {
    const items = menuRows()
    if (items.length === 0) return
    const active = items.findIndex(item => item === document.activeElement)
    const next = active === -1
      ? (offset > 0 ? 0 : items.length - 1)
      : (active + offset + items.length) % items.length
    items[next]?.focus()
  }

  const onRootKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape' && open) {
      event.preventDefault()
      if (pane.kind === 'detail') backFromDetail(pane.pane, pane.returnTo)
      else if (activePane === 'model' && hasEffortSlider) backToEffort()
      else close(true)
      return
    }
    if (!open) return
    if (pane.kind === 'detail' && event.key === 'Tab') {
      event.preventDefault()
      close(true)
      return
    }
    if (activePane === 'root') {
      if (event.key === 'Tab') {
        const focused = document.activeElement
        const opts = optionRows()
        if (event.shiftKey) {
          event.preventDefault()
          const optIdx = opts.findIndex(item => item === focused)
          if (optIdx > 0) opts[optIdx - 1]?.focus()
          else if (optIdx === 0 && modelTriggerRef.current !== null) modelTriggerRef.current.focus()
          else if (focused === modelTriggerRef.current && sliderRef.current !== null) sliderRef.current.focus()
          else close(true)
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
          if (opts.length > 0) opts[0]?.focus()
          else modelTriggerRef.current.click()
          return
        }
        const opt = opts.find(item => item === focused)
        if (opt !== undefined) {
          event.preventDefault()
          opt.click()
        }
        return
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        if (document.activeElement === triggerRef.current) {
          const opts = optionRows()
          if (event.key === 'ArrowDown') (sliderRef.current ?? modelTriggerRef.current)?.focus()
          else (opts.at(-1) ?? modelTriggerRef.current ?? sliderRef.current)?.focus()
          return
        }
        moveFocus(event.key === 'ArrowDown' ? 1 : -1)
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
    if (showSearch && event.target === searchRef.current
      && (event.key === 'Enter' || (event.key === 'Tab' && !event.shiftKey))) {
      if (event.key === 'Tab' && visibleModels.length === 0) return
      event.preventDefault()
      const highlighted = visibleModels[activeModelIndex]
      if (!busy && highlighted !== undefined) choose(highlighted)
      return
    }
    if (event.key === 'Tab') {
      if (event.shiftKey) {
        event.preventDefault()
        if (hasEffortSlider) backToEffort()
        else close(true)
        return
      }
      const focused = document.activeElement
      const rows = menuRows()
      const row = rows.find(item => item === focused)
      if (row !== undefined) {
        event.preventDefault()
        row.click()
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
      ;(checked ?? rows[0])?.focus()
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      moveFocus(event.key === 'ArrowDown' ? 1 : -1)
    }
  }

  const onBlur = (event: FocusEvent<HTMLDivElement>): void => {
    if (draggingRef.current) return
    // Clicking explanation text can clear focus without leaving its page.
    if (pane.kind === 'detail' && event.relatedTarget === null) return
    if (rootRef.current?.contains(event.relatedTarget) === true
      || menuRef.current?.contains(event.relatedTarget) === true) return
    close()
  }

  const choose = (selection: ModelSelection): void => {
    if (state.current?.provider === selection.provider && state.current.model === selection.model) {
      closeAfterSelection()
      return
    }
    submit(selection, true)
  }

  const waiting = currentChoice === undefined && state.status === 'loading'
  const modelLabel = waiting
    ? t('trigger.loading')
    : currentChoice?.model.name ?? t('trigger.fallback')
  const showTeam = teamEnabled && !waiting
  const modelsIcon = <IconDataOutlineRegular size={16} />
  const teamIcon = showTeam ? renderSlot('conversation.input.model.teamIcon', { size: 14 }) : null
  const triggerLabel = displayEffortLabel === undefined ? modelLabel : `${modelLabel} · ${displayEffortLabel}`
  const triggerDescription = showTeam ? `${triggerLabel} · ${t('trigger.team')}` : triggerLabel
  let triggerAria: string
  if (waiting) triggerAria = modelLabel
  else if (currentChoice === undefined) triggerAria = showTeam ? triggerDescription : t('trigger.selectAria')
  else if (showTeam || displayEffortLabel === undefined) triggerAria = t('trigger.aria', { model: triggerDescription })
  else triggerAria = t('trigger.ariaEffort', { model: modelLabel, effort: displayEffortLabel })

  const renderModelLabel = (
    provider: ModelLabelOwner['provider'], model: ModelLabelOwner['model'],
    placement: ModelLabelOwner['placement'], selected: boolean,
  ) => (
    <span data-provider-id={provider.id} data-model-id={model.id}>
      {renderSlot('conversation.input.model.label', {
        provider, model, placement, selected,
      }, {
        fallback: model.name,
      })}
    </span>
  )

  let modelIndex = 0
  const modelRef = () => {
    const at = modelIndex++
    return (node: HTMLButtonElement | null) => { itemRefs.current[at] = node }
  }

  return (
    <div
      ref={rootRef}
      className={css.root}
      onKeyDown={onRootKeyDown}
      onBlur={onBlur}
      onMouseDown={(event) => {
        // WebKit blurs a focused row before click unless the button's mousedown
        // keeps focus. Non-focusable card content preserves focus inside the card,
        // while text inputs, links, plugin controls, and detail prose keep default behavior.
        const target = event.target as Partial<Element>
        if (target.closest?.('button') != null
          || (pane.kind !== 'detail' && menuRef.current?.contains(event.target as Node) === true
            && target.closest?.('a[href], input, select, textarea, [role="button"], [role="slider"], [contenteditable], [tabindex]') === null)
        ) event.preventDefault()
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        className={clsx(css.trigger, open && css.triggerOpen, showTeam && css.teamMode)}
        style={anchorStyle}
        aria-label={triggerAria}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? `${id}-menu` : undefined}
        title={triggerDescription}
        aria-busy={busy}
        data-selection-focus={selectionFocus ? '' : undefined}
        onBlur={() => { setSelectionFocus(false) }}
        disabled={locked}
        onClick={() => {
          if (open) close(true)
          else show()
        }}
      >
        <span className={css.triggerIcon}>
          {showTeam
            ? renderSlot('conversation.input.model.teamIcon', { size: 16 }, { fallback: modelsIcon })
            : modelsIcon}
        </span>
        <span className={css.triggerLabel}>
          {currentChoice === undefined ? modelLabel : renderModelLabel(currentChoice.group.provider, currentChoice.model, 'trigger', true)}
        </span>
        {teamIcon != null && <span className={css.teamIcon}>{teamIcon}</span>}
        {displayEffortLabel !== undefined && <span className={css.triggerEffort}>{displayEffortLabel}</span>}
        {busy && <StateDot state="ongoing" />}
      </button>

      {/* Portaled to the application document's body so overflow clips cannot
          crop the card; synthetic events still bubble through this subtree. */}
      {open && <Portal>
        <MenuSurface
          ref={menuRef}
          data-model-menu=""
          tabIndex={pane.kind === 'detail' ? -1 : undefined}
          id={`${id}-menu`}
          className={clsx(
            css.menu,
            activePane === 'root' && css.menuSlider,
            activePane === 'model' && css.menuModels,
            activePane === 'detail' && css.menuDetail,
            menuBelow && css.menuBelow,
          )}
          style={anchorStyle}
          role={pane.kind === 'root' ? 'menu' : 'group'}
          aria-label={pane.kind === 'detail' ? pane.pane.title : t('menu.aria')}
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
              {state.failures.map(failure => (
                <div className={css.warning} key={failure.id}>
                  <span>{t('warning.groupLoad', { name: failure.id === 'deepseek-account' ? t('provider.account') : failure.name, message: failure.message })}</span>
                  <button type="button" className={css.retry} onClick={reload}>{t('retry')}</button>
                </div>
              ))}
              <div className={css.effortHead}>
                <span className={css.effortEyebrow} aria-hidden="true">{t('menu.effort')}</span>
                <span className={css.effortNowRow}>
                  <span key={displayEffortLabel} className={clsx(css.effortNow, displayEffortIsMax && css.effortNowMax)}>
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
              <EffortSlider
                key={`${currentChoice.group.id}\0${currentChoice.model.id}`}
                label={t('menu.effort')}
                choices={effortChoices}
                committedIndex={committedEffortIndex}
                pendingIndex={pendingEffortIndex}
                revertSeq={effortRevertSeq}
                fallbackValueText={effortLabel ?? ''}
                busy={busy}
                sliderRef={sliderRef}
                draggingRef={draggingRef}
                onChoose={chooseEffort}
                onConfirmClose={closeAfterSelection}
                onPreviewChange={setEffortPreview}
              />
              <div ref={optionsRef} className={css.optionsSlot}>
                {renderSlot('conversation.input.model.options', { ...controls, openPane: openDetail })}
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
              {showSearch && (
                <div className={css.searchRow}>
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
                    onChange={updateQuery}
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
                </div>
              )}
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
                {filteredGroups.map(group => (
                  <MenuGroup key={group.id} label={group.provider.name}>
                    {group.models.map((model) => {
                      const index = modelIndex
                      const ref = modelRef()
                      const selected = state.current?.provider === group.id && state.current.model === model.id
                      const description = model.description?.trim()
                      const rowTitle = description ? `${model.name} — ${description}` : model.name
                      return (
                        <button
                          ref={ref}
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
                          title={rowTitle}
                          disabled={busy}
                          onClick={() => { choose({ provider: group.id, model: model.id }) }}
                        >
                          <span className={css.optionCopy}>
                            <span className={css.modelName}>{renderModelLabel(group.provider, model, 'option', selected)}</span>
                          </span>
                          <span className={css.check}>
                            {pending?.provider === group.id && pending.model === model.id && !isEffortPending
                              ? <StateDot state="ongoing" />
                              : selected ? <IconCheckOutlineRegular /> : null}
                          </span>
                        </button>
                      )
                    })}
                  </MenuGroup>
                ))}
              </div>
              {state.status === 'ready' && filteredGroups.length === 0 && (
                <div className={css.empty} role="status">{t(choices.length === 0 ? 'empty.models' : 'search.empty')}</div>
              )}
              {!hasEffortSlider && (
                <div ref={optionsRef} className={clsx(css.optionsSlot, css.optionsSlotModel)}>
                  {renderSlot('conversation.input.model.options', { ...controls, openPane: openDetail })}
                </div>
              )}
            </div>
          )}

          {pane.kind === 'detail' && (
            <div className={clsx(css.groups, 'scrollable')}>
              {renderSlot('conversation.input.model.pane', controls, { entryKey: pane.pane.key })}
            </div>
          )}
        </MenuSurface>
      </Portal>}
      {toast !== null && (
        <Toast
          key={toast.seq}
          text={toast.text}
          icon={<IconWarningOutlineRegular />}
          anchor={rootRef.current?.closest<HTMLElement>('[data-composer-card]') ?? null}
          onDone={dismissToast}
        />
      )}
    </div>
  )
}
