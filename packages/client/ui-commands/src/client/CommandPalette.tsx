/**
 * Global Quick Command Palette (`shell.overlay`).
 * Web responds to Mod+K and Mod+Shift+K; Desktop reserves Mod+K for session search
 * and responds to Mod+Shift+K to avoid keybinding collision.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import clsx from 'clsx'
import {
  IconAlarmClockOutlineRegular,
  IconApiOutlineRegular,
  IconBranchOutlineRegular,
  IconCheckOutlineRegular,
  IconClockOutlineRegular,
  IconCloseOutlineRegular,
  IconCodeOutlineRegular,
  IconDarkOutlineRegular,
  IconDataOutlineRegular,
  IconDatabaseOutlineRegular,
  IconFolderOpenOutlineRegular,
  IconFollowsystemOutlineRegular,
  IconLightOutlineRegular,
  IconMicrophoneOutlineRegular,
  IconNewChatOutlineRegular,
  IconPersonalizationOutlineRegular,
  IconPluginPinwheelOutlineRegular,
  IconSearchOutlineRegular,
  IconSettingsOutlineRegular,
  IconSparkleRegular,
  IconUserOutlineRegular,
  Modal,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  buildPaletteItems,
  groupPaletteItems,
  type CommandPaletteAdapter,
  type PaletteIconKind,
  type PaletteItem,
} from './palette-model.ts'
import css from './CommandPalette.module.css'

/** Injected business face of the global Command Palette overlay entry. */
export interface CommandPaletteInjected {
  readonly palette: CommandPaletteAdapter
}

/** Full props for {@link CommandPalette}. */
export type CommandPaletteProps = CommandPaletteInjected & PropsLocale<'command'>

function PaletteRowGlyph({ item }: { readonly item: PaletteItem }): ReactNode {
  if (item.icon !== undefined) {
    const CustomIcon = item.icon
    return <CustomIcon size={15} />
  }
  const map: Readonly<Record<PaletteIconKind, ReactNode>> = {
    'new-session': <IconNewChatOutlineRegular size={15} />,
    'companion': <IconUserOutlineRegular size={15} />,
    'schedules': <IconAlarmClockOutlineRegular size={15} />,
    'graph': <IconBranchOutlineRegular size={15} />,
    'plugins': <IconPluginPinwheelOutlineRegular size={15} />,
    'mcp': <IconApiOutlineRegular size={15} />,
    'settings-general': <IconSettingsOutlineRegular size={15} />,
    'settings-models': <IconDataOutlineRegular size={15} />,
    'settings-voice': <IconMicrophoneOutlineRegular size={15} />,
    'settings-pet': <IconPersonalizationOutlineRegular size={15} />,
    'settings-knowledge': <IconDatabaseOutlineRegular size={15} />,
    'settings-memory': <IconSparkleRegular size={15} />,
    'workspace': <IconFolderOpenOutlineRegular size={15} />,
    'session': <IconClockOutlineRegular size={15} />,
    'command': <IconCodeOutlineRegular size={15} />,
    'theme-light': <IconLightOutlineRegular size={15} />,
    'theme-dark': <IconDarkOutlineRegular size={15} />,
    'theme-system': <IconFollowsystemOutlineRegular size={15} />,
  }
  return map[item.iconKind]
}

function isDesktopHost(): boolean {
  return typeof document !== 'undefined' && document.documentElement.dataset.platform !== undefined
}

function isMacPlatform(): boolean {
  if (typeof document !== 'undefined' && document.documentElement.dataset.platform === 'darwin') return true
  if (typeof navigator !== 'undefined' && /mac|iphone|ipad/iu.test(navigator.platform)) return true
  return false
}

function isPaletteShortcut(event: KeyboardEvent): boolean {
  const isKeyK = event.key.toLowerCase() === 'k' || event.code === 'KeyK'
  if (!(event.metaKey || event.ctrlKey) || event.altKey || !isKeyK) return false
  // Desktop assigns Mod+K to session.search in ui-workspace; Mod+Shift+K opens the palette everywhere.
  return event.shiftKey || !isDesktopHost()
}

const PALETTE_MAX_WIDTH_PX = 620
const PALETTE_VIEWPORT_EDGE_PX = 12

function resolveMainContentElement(): HTMLElement | null {
  if (typeof document === 'undefined') return null
  const mainSlot = document.querySelector<HTMLElement>('[data-slot="main"]')
  const candidates: (HTMLElement | null)[] = [
    mainSlot,
    mainSlot?.parentElement ?? null,
    document.querySelector<HTMLElement>('[data-conversation-content]'),
    document.querySelector<HTMLElement>('main'),
  ]
  for (const el of candidates) {
    if (el === null) continue
    if (el.getBoundingClientRect().width > 0) return el
  }
  return null
}

function computePaletteOffsetX(mainRect: DOMRect, viewportWidth: number, panelWidth: number): number {
  if (viewportWidth <= 0 || mainRect.width <= 0) return 0
  const rawOffset = Math.round(mainRect.left + mainRect.width / 2 - viewportWidth / 2)
  const maxOffset = Math.max(0, Math.floor((viewportWidth - panelWidth) / 2) - PALETTE_VIEWPORT_EDGE_PX)
  return Math.max(-maxOffset, Math.min(maxOffset, rawOffset))
}

function shouldYieldShortcut(target: EventTarget | null, panel: HTMLDivElement | null): boolean {
  const candidates: (Element | null)[] = [
    target instanceof Element ? target : null,
    typeof document !== 'undefined' ? document.activeElement : null,
  ]
  for (const el of candidates) {
    if (el === null) continue
    if (panel !== null && panel.contains(el)) continue
    if (el.closest('[data-mod-k-owner]') !== null) return true
    if (el instanceof HTMLInputElement && el.type === 'search') return true
  }
  return false
}

/**
 * Global Quick Command Palette overlay. Renders nothing while closed.
 * @param props - injected runtime adapter and localized `command` translator.
 * @returns modal palette tree while open; null while closed.
 */
export function CommandPalette({ palette, t }: CommandPaletteProps): ReactNode {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const shellRef = useRef<HTMLDivElement>(null)
  const resultsRef = useRef<HTMLDivElement>(null)
  const listId = useId()

  const subscribe = useCallback((listener: () => void) => palette.subscribe(listener), [palette])
  const getSnapshot = useCallback(() => palette.getSnapshot(), [palette])
  const snapshot = useSyncExternalStore(subscribe, getSnapshot)

  const close = useCallback(() => {
    setOpen(false)
    setQuery('')
    setActiveIndex(0)
  }, [])

  const openPalette = useCallback(() => {
    palette.warm?.()
    setQuery('')
    setActiveIndex(0)
    setOpen(true)
  }, [palette])

  useEffect(() => {
    if (!open) return
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [open])

  useLayoutEffect(() => {
    if (!open) return
    const dialog = shellRef.current?.closest<HTMLElement>('[role="dialog"]') ?? null
    if (dialog === null) return

    const syncOffset = (): void => {
      const mainEl = resolveMainContentElement()
      if (mainEl === null) {
        dialog.style.removeProperty('--dsh-command-palette-offset-x')
        return
      }
      const viewportWidth = window.innerWidth
      const measuredPanelWidth = dialog.getBoundingClientRect().width
      const panelWidth = measuredPanelWidth > 0
        ? measuredPanelWidth
        : Math.min(PALETTE_MAX_WIDTH_PX, Math.max(0, viewportWidth - PALETTE_VIEWPORT_EDGE_PX * 2))
      const offsetX = computePaletteOffsetX(mainEl.getBoundingClientRect(), viewportWidth, panelWidth)
      if (offsetX === 0) dialog.style.removeProperty('--dsh-command-palette-offset-x')
      else dialog.style.setProperty('--dsh-command-palette-offset-x', `${String(offsetX)}px`)
    }

    let rafId: number | null = null
    const cancelScheduledSync = (): void => {
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId)
      }
      rafId = null
    }
    const syncNow = (): void => {
      cancelScheduledSync()
      syncOffset()
    }
    const scheduleSyncOffset = (): void => {
      if (typeof requestAnimationFrame !== 'function') {
        syncOffset()
        return
      }
      if (rafId !== null) return
      rafId = requestAnimationFrame(() => {
        rafId = null
        syncOffset()
      })
    }

    syncNow()
    window.addEventListener('resize', syncNow)
    const mainEl = resolveMainContentElement()
    const observer = typeof ResizeObserver !== 'undefined' && mainEl !== null
      ? new ResizeObserver(scheduleSyncOffset)
      : null
    if (observer !== null && mainEl !== null) observer.observe(mainEl)
    return () => {
      cancelScheduledSync()
      window.removeEventListener('resize', syncNow)
      observer?.disconnect()
      dialog.style.removeProperty('--dsh-command-palette-offset-x')
    }
  }, [open])

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || event.repeat) return
      if (!isPaletteShortcut(event)) return
      const dialog = inputRef.current?.closest<HTMLDivElement>('[data-shortcut-modal="command-palette"]') ?? null
      if (!open && !event.shiftKey && shouldYieldShortcut(event.target, dialog)) return
      event.preventDefault()
      if (open) close()
      else openPalette()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [open, openPalette, close])

  const allItems = useMemo(
    () => (open ? buildPaletteItems(snapshot, palette.actions, t) : []),
    [open, snapshot, palette.actions, t],
  )
  const groups = useMemo(
    () => (open ? groupPaletteItems(allItems, query, t) : []),
    [open, allItems, query, t],
  )
  const flatItems = useMemo(() => groups.flatMap(group => group.items), [groups])
  const safeIndex = flatItems.length === 0 ? -1 : Math.min(activeIndex, flatItems.length - 1)

  useEffect(() => {
    if (!open || safeIndex < 0) return
    const activeEl = resultsRef.current?.querySelector('[data-palette-active="true"]')
    if (activeEl !== null && activeEl !== undefined && typeof activeEl.scrollIntoView === 'function') {
      activeEl.scrollIntoView({ block: 'nearest' })
    }
  }, [open, safeIndex, flatItems])

  const executeItem = useCallback((item: PaletteItem | undefined) => {
    if (item === undefined) return
    close()
    void item.run()
  }, [close])

  const onPanelKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.nativeEvent.isComposing) return
    switch (event.key) {
      case 'ArrowDown':
        if (flatItems.length === 0) return
        event.preventDefault()
        setActiveIndex(prev => (prev + 1) % flatItems.length)
        return
      case 'ArrowUp':
        if (flatItems.length === 0) return
        event.preventDefault()
        setActiveIndex(prev => (prev - 1 + flatItems.length) % flatItems.length)
        return
      case 'Enter':
        if (safeIndex < 0) return
        event.preventDefault()
        executeItem(flatItems[safeIndex])
        return
      case 'Escape':
        event.preventDefault()
        close()
        return
      default:
    }
  }

  if (!open) return null

  const shortcutBadge = isDesktopHost()
    ? (isMacPlatform() ? t('palette.shortcutBadgeDesktop') : t('palette.shortcutBadgeDesktopWin'))
    : (isMacPlatform() ? t('palette.shortcutBadge') : t('palette.shortcutBadgeWin'))
  let runningIndex = 0

  return (
    <Modal open={open} headless onClose={close} title={t('palette.dialogAria')} shortcutModal="command-palette" className={clsx(css.panel)}>
      <div ref={shellRef} className={css.shell} onKeyDown={onPanelKeyDown} data-command-palette-dialog>
        <div className={css.searchBar}>
          <span className={css.searchIcon} aria-hidden="true">
            <IconSearchOutlineRegular size={16} />
          </span>
          <input
            ref={inputRef}
            type="text"
            className={css.searchInput}
            placeholder={t('palette.searchPlaceholder')}
            aria-label={t('palette.searchAria')}
            aria-controls={listId}
            data-modal-autofocus=""
            value={query}
            onChange={(event) => {
              setQuery(event.currentTarget.value)
              setActiveIndex(0)
            }}
          />
          {query !== '' && (
            <button
              type="button"
              className={css.clearButton}
              aria-label={t('palette.clearSearch')}
              onClick={() => {
                setQuery('')
                setActiveIndex(0)
                inputRef.current?.focus()
              }}
            >
              <IconCloseOutlineRegular size={12} />
            </button>
          )}
          <span className={css.shortcutChip} aria-hidden="true">{shortcutBadge}</span>
        </div>

        <div ref={resultsRef} id={listId} className={css.results} aria-label={t('palette.listAria')} role="list">
          {groups.length === 0 ? (
            <div className={css.emptyState} role="status">
              <p className={css.emptyTitle}>{t('palette.emptyTitle')}</p>
              <p className={css.emptyHint}>{t('palette.emptyHint')}</p>
            </div>
          ) : (
            groups.map(group => (
              <section key={group.id} className={css.group} data-palette-group={group.id}>
                <div className={css.groupHeading}>{group.heading}</div>
                <ul className={css.groupList}>
                  {group.items.map((item) => {
                    const index = runningIndex++
                    const selected = index === safeIndex
                    return (
                      <li key={item.id} role="listitem">
                        <button
                          type="button"
                          className={clsx(css.row, selected && css.rowActive)}
                          data-palette-item={item.id}
                          data-palette-active={selected ? 'true' : undefined}
                          aria-current={selected ? 'true' : undefined}
                          onMouseEnter={() => { setActiveIndex(index) }}
                          onClick={() => { executeItem(item) }}
                        >
                          <span className={css.rowIcon} aria-hidden="true"><PaletteRowGlyph item={item} /></span>
                          <span className={css.rowBody}>
                            <span className={css.rowTitleLine}>
                              <span className={css.rowTitle}>{item.title}</span>
                              {item.slashHint !== undefined && item.slashHint !== item.title && (
                                <span className={css.rowSlashHint}>{item.slashHint}</span>
                              )}
                            </span>
                            {item.subtitle !== undefined && <span className={css.rowSubtitle}>{item.subtitle}</span>}
                          </span>
                          <span className={css.rowTrailing}>
                            {item.badge !== undefined && <span className={css.activeMeta}>{item.badge}</span>}
                            {item.active === true && (
                              <span className={css.checkIcon} aria-hidden="true"><IconCheckOutlineRegular size={14} /></span>
                            )}
                            {selected && <span className={css.enterCue} aria-hidden="true">↵</span>}
                          </span>
                        </button>
                      </li>
                    )
                  })}
                </ul>
              </section>
            ))
          )}
        </div>

        <div className={css.footer}>
          <div className={css.footerHints}>
            <span>{t('palette.footerNavigate')}</span>
            <span className={css.footerDot} aria-hidden="true">·</span>
            <span>{t('palette.footerExecute')}</span>
            <span className={css.footerDot} aria-hidden="true">·</span>
            <span>{t('palette.footerClose')}</span>
          </div>
        </div>
      </div>
    </Modal>
  )
}
