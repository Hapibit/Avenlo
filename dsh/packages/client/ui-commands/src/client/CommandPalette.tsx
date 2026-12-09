/**
 * Global Quick Command Palette (`Cmd+K` / `Ctrl+K`), mounted in `shell.overlay`.
 * Provides real-time fuzzy search over live runtime pages, settings sections,
 * workspaces, recent sessions, registered slash commands, and appearance modes.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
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
  IconNewChatOutlineRegular,
  IconPluginPinwheelOutlineRegular,
  IconSearchOutlineRegular,
  IconSettingsOutlineRegular,
  IconSparkleRegular,
  IconUserOutlineRegular,
  Modal,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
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
  /** Reactive runtime adapter backing palette entries and actions. */
  readonly palette: CommandPaletteAdapter
}

/** Full props for {@link CommandPalette}. */
export type CommandPaletteProps = CommandPaletteInjected & PropsLocale<'command'>

/** Render the crisp 15px glyph corresponding to one palette entry. */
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
    'settings-voice': <IconSparkleRegular size={15} />,
    'settings-pet': <IconUserOutlineRegular size={15} />,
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

/** Whether the keyboard event is a plain `Cmd+K` or `Ctrl+K` trigger. */
function isModK(event: KeyboardEvent): boolean {
  return (event.metaKey || event.ctrlKey)
    && !event.altKey
    && !event.shiftKey
    && event.key.toLowerCase() === 'k'
}

/**
 * Whether focus/target currently resides in a dedicated search input or
 * control explicitly claiming `Mod+K` (for example the memory page search box).
 */
function shouldYieldModK(target: EventTarget | null, panel: HTMLDivElement | null): boolean {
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

/** Detect macOS platform purely for choosing the `⌘K` vs `Ctrl+K` hint label. */
function isMacPlatform(): boolean {
  if (typeof document !== 'undefined' && document.documentElement.dataset.platform === 'darwin') return true
  if (typeof navigator !== 'undefined' && /mac|iphone|ipad/iu.test(navigator.platform)) return true
  return false
}

/**
 * Global `Cmd/Ctrl + K` Quick Command Palette overlay.
 * Stays mounted in `shell.overlay` with zero visual footprint while closed.
 * @param props - injected runtime adapter and localized `command` translator.
 * @returns portaled Apple Sequoia HIG frosted glass palette while open; null while closed.
 */
export function CommandPalette({ palette, t }: CommandPaletteProps): ReactNode {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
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

  // Focus the search input immediately on open.
  useEffect(() => {
    if (!open) return
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [open])

  // Global Cmd+K / Ctrl+K listener:
  // - Listens on document bubble so local element/React onKeyDown handlers run first
  //   and can preventDefault() to keep Mod+K ownership.
  // - Companion window listener catches synthetic events dispatched directly on window,
  //   deduplicated via WeakSet so bubbled events never toggle twice.
  useEffect(() => {
    const seen = new WeakSet<KeyboardEvent>()
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (seen.has(event)) return
      if (event.defaultPrevented || event.isComposing || event.repeat) return
      if (!isModK(event)) return
      const dialog = inputRef.current?.closest<HTMLDivElement>('[data-shortcut-modal="command-palette"]') ?? null
      if (!open && shouldYieldModK(event.target, dialog)) return
      seen.add(event)
      event.preventDefault()
      if (open) close()
      else openPalette()
    }
    document.addEventListener('keydown', handleKeyDown)
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('keydown', handleKeyDown)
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
  const flatItems = useMemo(
    () => groups.flatMap(group => group.items),
    [groups],
  )

  // Clamp highlight when filtered results shrink or query resets.
  const safeIndex = flatItems.length === 0 ? -1 : Math.min(activeIndex, flatItems.length - 1)

  // Scroll the highlighted item into view as keyboard selection moves.
  useEffect(() => {
    if (!open || safeIndex < 0) return
    resultsRef.current?.querySelector('[data-palette-active="true"]')?.scrollIntoView({ block: 'nearest' })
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

  const shortcutBadge = isMacPlatform() ? t('palette.shortcutBadge') : t('palette.shortcutBadgeWin')
  let runningIndex = 0

  return (
    <Modal
      open={open}
      headless
      onClose={close}
      title={t('palette.dialogAria')}
      shortcutModal="command-palette"
      className={clsx(css.panel)}
    >
      <div className={css.shell} onKeyDown={onPanelKeyDown} data-command-palette-dialog>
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

        <div
          ref={resultsRef}
          id={listId}
          className={css.results}
          aria-label={t('palette.listAria')}
          role="list"
        >
          {groups.length === 0 ? (
            <div className={css.emptyState} role="status">
              <p className={css.emptyTitle}>{t('palette.emptyTitle')}</p>
              <p className={css.emptyHint}>{t('palette.emptyHint')}</p>
            </div>
          ) : (
            groups.map((group) => (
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
                          <span className={css.rowIcon} aria-hidden="true">
                            <PaletteRowGlyph item={item} />
                          </span>
                          <span className={css.rowBody}>
                            <span className={css.rowTitleLine}>
                              <span className={css.rowTitle}>{item.title}</span>
                              {item.slashHint !== undefined && item.slashHint !== item.title && (
                                <span className={css.rowSlashHint}>{item.slashHint}</span>
                              )}
                            </span>
                            {item.subtitle !== undefined && (
                              <span className={css.rowSubtitle}>{item.subtitle}</span>
                            )}
                          </span>
                          <span className={css.rowTrailing}>
                            {item.badge !== undefined && (
                              <span className={css.activeMeta}>{item.badge}</span>
                            )}
                            {item.active === true && (
                              <span className={css.checkIcon} aria-hidden="true">
                                <IconCheckOutlineRegular size={14} />
                              </span>
                            )}
                            {selected && (
                              <span className={css.enterCue} aria-hidden="true">↵</span>
                            )}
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
