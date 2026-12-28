/**
 * Two-pane sidebar shell combining a persistent 56px icon rail with a collapsible
 * workspace drawer. Preserves 0.4 drawer/modal focus, access gating, HOC session
 * action, panel factories, scroll handoff, and Windows/macOS titlebar handling.
 * @see [Collapse behavior](../../README.md#collapse-behavior)
 */
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import clsx from 'clsx'
import {
  FishLogo, IconAppsAddOutlineRegular, IconCloseOutlineRegular, IconNewChatOutlineMedium, IconNewChatOutlineRegular,
  IconPanelLeftOutlineRegular, IconPinFillRegular, focusWithoutRing, isBehindModal, isDarwinDesktop, Menu, ShortcutKeys, Toast,
  Tooltip, useModalLayer, writeClipboard,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsRenderFactories, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  SidebarPanelActionsOwnerProps, SidebarPanelMetadata, SidebarRootComponentProps, SidebarRootInjected, SidebarSectionHookContext,
  SidebarSectionOwnerProps,
} from './contract/slots.ts'
import { FIXED_PANEL_ID } from './panel-pins.ts'
import { createScrollHandoff } from './scroll-handoff.ts'
import css from './SidebarRoot.module.css'

/** Wide-content unmount delay; matches the 150ms wide-content fade-out. */
const COLLAPSE_SETTLE_MS = 150

/** Featured Companion panel id rendered in the workspace drawer with a neutral heart icon. */
const COMPANION_PANEL_ID = 'avenlo-companion'

/** Format complete-build metadata for the local brand badge. */
function localBuildVersion(): string | undefined {
  const version = process.env.DSH_CLIENT_VERSION
  if (version === undefined) return undefined
  const commit = process.env.DSH_CLIENT_COMMIT_HASH
  return version
    + (commit === undefined ? '' : `-${commit}`)
    + (process.env.DSH_CLIENT_GIT_DIRTY === 'true' ? '-dirty' : '')
}

function HomeGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
      <path
        fill="currentColor"
        d="M12 3.2 4 9.7V19.5a1.5 1.5 0 0 0 1.5 1.5H10v-5.5h4V21h4.5a1.5 1.5 0 0 0 1.5-1.5V9.7z"
      />
    </svg>
  )
}

function CompanionHeartGlyph({ size = 16 }: { readonly size?: number }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 19.5s-7.5-4.4-7.5-9.6A4.1 4.1 0 0 1 12 7.6a4.1 4.1 0 0 1 7.5 2.3c0 5.2-7.5 9.6-7.5 9.6z" />
    </svg>
  )
}

type PanelRowProps =
  Pick<SidebarPanelMetadata, 'id' | 'label'>
  & Pick<SidebarSectionOwnerProps, 'wide'>
  & Pick<PropsRuntime<'sidebar'>, 'usePanelInfo'>
  & Pick<InjectFace<SidebarRootInjected>, 'selectPanel' | 'trackEntryClick' | 'setPinned'>
  & {
    readonly unpinLabel: string
    readonly unpinTooltip: string
    readonly canUnpin: boolean
    readonly railIcon?: boolean
    readonly featuredCompanion?: boolean
  }
  & PropsRenderFactories

/** Analytics category of an official panel; other panels are never reported. */
function officialEntry(id: string): 'plugin' | 'cron' | undefined {
  if (id === 'plugins') return 'plugin'
  return id === 'schedules' ? 'cron' : undefined
}

/** Each panel row subscribes only to its own selection state. */
function PanelRow({
  id, label, wide, railIcon = false, featuredCompanion = false,
  unpinLabel, unpinTooltip, canUnpin, usePanelInfo, selectPanel, setPinned, trackEntryClick, renderFactorySlot,
}: PanelRowProps) {
  const active = usePanelInfo(info => info.activePanelId === id)
  const trailing = useId()
  const iconOnly = railIcon || !wide
  const iconSize = iconOnly ? 18 : 16
  return (
    <div className={clsx(
      css.panelEntry,
      !iconOnly && css.panelEntryWide,
      featuredCompanion && !iconOnly && css.companionEntry,
      active && css.panelEntryActive,
    )}>
      <Tooltip label={label} delayMs={500} side="right" disabled={!iconOnly}>
        <button
          type="button"
          className={clsx(
            css.panelRow,
            railIcon && css.railBtn,
            featuredCompanion && !iconOnly && css.companionRow,
            active && css.panelActive,
          )}
          aria-label={label}
          aria-describedby={trailing}
          aria-current={active ? 'page' : undefined}
          onClick={() => {
            const entry = officialEntry(id)
            if (entry !== undefined) trackEntryClick({ menu_name: entry, position: 'sidebar' })
            selectPanel(id)
          }}
        >
          <span className={clsx(css.panelGlyph, featuredCompanion && css.companionGlyph)} aria-hidden="true">
            {featuredCompanion
              ? <CompanionHeartGlyph size={iconSize} />
              : renderFactorySlot('sidebar.panel.icon', { id, size: iconSize, active })}
          </span>
          {!iconOnly && (
            <span className={clsx(css.panelTitle, css.wide)}>
              {label}
            </span>
          )}
          <span id={trailing} className={css.panelTrailing}>
            {renderFactorySlot('sidebar.panel.trailing', { id, wide: !iconOnly, active })}
          </span>
        </button>
      </Tooltip>
      {!iconOnly && canUnpin && (
        <Tooltip label={unpinTooltip} side="bottom" align="end" delayMs={500} portal>
          <button
            type="button"
            className={css.panelUnpin}
            aria-label={unpinLabel}
            onClick={(event) => {
              const root = event.currentTarget.closest(`.${css.root}`)
              const more = root?.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')
              if (more != null) focusWithoutRing(more)
              setPinned(id, false)
            }}
          >
            <IconPinFillRegular size={14} />
          </button>
        </Tooltip>
      )}
    </div>
  )
}

type PanelMoreMenuProps =
  Pick<SidebarSectionOwnerProps, 'wide'>
  & Omit<SidebarPanelActionsOwnerProps, 'onDismiss'>
  & PropsRenderSlots<'sidebar.panellist.actions'>
  & Pick<InjectFace<SidebarRootInjected>, 'trackEntryClick'>
  & { readonly label: string; readonly railIcon?: boolean }

/** The panel list's More launcher: persistent icon button inside the 56px rail. */
function PanelMoreMenu({
  wide, railIcon = false, label, entries, onOpen, onPinnedChange, trackEntryClick, renderSlot,
}: PanelMoreMenuProps) {
  const [open, setOpen] = useState(false)
  const onDismiss = useCallback((): void => { setOpen(false) }, [])
  const iconOnly = railIcon || !wide
  return (
    <Menu open={open} onClose={onDismiss} portal autoFocus className={css.moreAnchor} listClassName={css.moreMenu}
      anchor={(
        <Tooltip label={label} delayMs={500} side="right" disabled={!iconOnly}>
          <button
            type="button"
            className={clsx(css.panelRow, railIcon && css.railBtn)}
            aria-label={label}
            aria-haspopup="menu"
            aria-expanded={open}
            onClick={() => {
              trackEntryClick({ menu_name: 'more', position: 'sidebar' })
              setOpen(value => !value)
            }}
          >
            <span className={css.panelGlyph} aria-hidden="true">
              <IconAppsAddOutlineRegular size={iconOnly ? 18 : 16} />
            </span>
            {!iconOnly && <span className={clsx(css.panelTitle, css.wide)}>{label}</span>}
          </button>
        </Tooltip>
      )}>
      {renderSlot('sidebar.panellist.actions', { entries, onOpen, onPinnedChange, onDismiss })}
    </Menu>
  )
}

/**
 * Render the two-pane sidebar column shell.
 * @param props - composed slot props (runtime share + injected callbacks, contract/slots.ts).
 * @returns the sidebar element tree.
 */
export function SidebarRoot({
  collapsed,
  width,
  drawer,
  animating,
  startSession,
  toggleSidebar,
  selectPanel,
  setPinned,
  trackEntryClick,
  useRemoteAccess,
  usePanels,
  useEntryPins,
  useEntryActions,
  useShortcuts,
  usePanelInfo,
  t,
  renderSlot,
  renderFactorySlot,
}: SidebarRootComponentProps) {
  const panels = usePanels(snapshot => snapshot)
  const unpinned = useEntryPins(ids => ids)
  const activePanelId = usePanelInfo(info => info.activePanelId)
  const hasEntryActions = useEntryActions(registered => registered)
  const shortcut = useShortcuts(rows => rows.find(row => row.id === 'sidebar.left.toggle'))
  const newShortcut = useShortcuts(rows => rows.find(row => row.id === 'session.new'))
  const canStartSession = useRemoteAccess('session/create')
  const toggleLabel = collapsed ? t('toggle.open') : t('toggle.collapse')
  const [settled, setSettled] = useState(collapsed)
  useEffect(() => {
    if (drawer || !collapsed) { setSettled(collapsed); return }
    const timer = window.setTimeout(() => { setSettled(true) }, COLLAPSE_SETTLE_MS)
    return () => { window.clearTimeout(timer) }
  }, [collapsed, drawer])
  const windowsTitlebar = document.documentElement.hasAttribute('data-windows-titlebar')
  const wide = drawer || (windowsTitlebar ? !collapsed : !collapsed || !settled)
  const collapsedWindowsCaption = windowsTitlebar && !wide
  const [scrollHandoff] = useState(createScrollHandoff)
  const sectionHookContext = useMemo<SidebarSectionHookContext>(
    () => ({ useSectionScroller: scrollHandoff.useSectionScroller }), [scrollHandoff],
  )
  const openNewSession = (): void => {
    trackEntryClick({ menu_name: 'new_session', position: windowsTitlebar && collapsed ? 'titlebar' : 'sidebar' })
    startSession()
  }
  const captionTooltipSide = windowsTitlebar || wide ? 'bottom' : 'right'
  const lastWideWidth = useRef(width)
  if (drawer || !collapsed) lastWideWidth.current = width

  const animateRail = useRef(!collapsed)
  if (drawer || !collapsed) animateRail.current = !collapsed

  const darwinDesktop = isDarwinDesktop()
  const column = useRef<HTMLDivElement>(null)
  const sidebarFocus = useRef<Element | null>(null)
  useModalLayer(column, drawer && !collapsed, toggleSidebar)
  useLayoutEffect(() => {
    const doc = column.current?.ownerDocument ?? document
    const active = doc.activeElement
    const controlled = sidebarFocus.current?.getAttribute('aria-controls')?.split(/\s+/) ?? []
    const ownsMenuFocus = controlled.some(id => doc.getElementById(id)?.contains(active))
    const lostSidebarFocus = sidebarFocus.current !== null
      && !sidebarFocus.current.isConnected
      && (active === null || active === doc.body)
    if (!collapsed && !lostSidebarFocus) return
    if (sidebarFocus.current !== active && !ownsMenuFocus && !lostSidebarFocus) return
    const opener = drawer || darwinDesktop
      ? doc.querySelector<HTMLElement>('[data-sidebar-opener]')
      : column.current?.querySelector<HTMLElement>('[data-sidebar-toggle]')
    if (opener != null && !isBehindModal(opener)) {
      focusWithoutRing(opener, { preventScroll: true })
      if (!column.current?.contains(opener)) sidebarFocus.current = null
    } else if (lostSidebarFocus) {
      sidebarFocus.current = null
    }
  }, [drawer, darwinDesktop, collapsed, collapsedWindowsCaption])
  const [pointerInside, setPointerInside] = useState(false)
  const trackPointer = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const rect = event.currentTarget.getBoundingClientRect()
    setPointerInside(event.clientX >= rect.left && event.clientX < rect.right
      && event.clientY >= rect.top && event.clientY < rect.bottom)
  }

  const buildVersion = localBuildVersion()
  const [copiedToast, setCopiedToast] = useState<number | null>(null)
  const clearCopiedToast = useCallback((): void => { setCopiedToast(null) }, [])
  const openPanel = useCallback((id: string): void => {
    const entry = officialEntry(id)
    if (entry !== undefined) trackEntryClick({ menu_name: entry, position: 'sidebar_more' })
    const panel = panels.find(candidate => candidate.id === id)
    if (panel !== undefined) selectPanel(panel.id)
  }, [panels, selectPanel, trackEntryClick])
  const copyVersion = (version: string) => (): void => {
    void writeClipboard(version).then((ok) => {
      if (ok) setCopiedToast(seq => (seq ?? 0) + 1)
    })
  }

  // Mount the dedicated drawer header only after the mobile drawer opens (and retain it
  // while sliding closed) so switching a collapsed rail into a hidden drawer never unmounts
  // a focused rail toggle.
  const drawerHeaderLatched = useRef(false)
  if (!drawer || darwinDesktop || collapsedWindowsCaption) {
    drawerHeaderLatched.current = false
  } else if (!collapsed) {
    drawerHeaderLatched.current = true
  }
  const mobileDrawer = drawer && !darwinDesktop && !collapsedWindowsCaption && drawerHeaderLatched.current
  const pinnedPanels = panels.filter(({ id }) => id === FIXED_PANEL_ID || !hasEntryActions || !unpinned.includes(id))
  const companionPanel = pinnedPanels.find(({ id }) => id === COMPANION_PANEL_ID)
  const railPanels = pinnedPanels.filter(({ id }) => id !== COMPANION_PANEL_ID)

  const toggleIconSize = windowsTitlebar || darwinDesktop ? 16 : 18
  const toggle = (
    <Tooltip label={toggleLabel} shortcutKeys={shortcut?.keys} delayMs={500} side={captionTooltipSide} portal={drawer} disabled={drawer}>
      <button
        data-sidebar-toggle
        data-modal-autofocus={drawer || undefined}
        type="button"
        className={clsx(css.iconButton, css.toggle, !windowsTitlebar && !darwinDesktop && css.railToggle, drawer && css.drawerClose)}
        aria-label={toggleLabel}
        aria-keyshortcuts={shortcut?.aria}
        onClick={() => { toggleSidebar() }}
      >
        {drawer
          ? <IconCloseOutlineRegular className={css.panelIcon} size={18} />
          : <IconPanelLeftOutlineRegular className={css.panelIcon} size={toggleIconSize} />}
        {!wide && renderSlot('sidebar.toggle.badge', {})}
      </button>
    </Tooltip>
  )

  const newSessionIcon = wide
    ? <IconNewChatOutlineMedium size={14} />
    : <IconNewChatOutlineRegular size={windowsTitlebar ? 16 : 18} />
  const newSessionButton = (
    <Tooltip label={t('session.new.label')} shortcutKeys={newShortcut?.keys} delayMs={500} side={captionTooltipSide} disabled={wide}>
      <button
        type="button"
        className={clsx(css.newSession, !wide && !windowsTitlebar && css.railNewSession)}
        aria-label={t('session.new.label')}
        aria-keyshortcuts={newShortcut?.aria}
        onClick={openNewSession}
      >
        <span className={css.newSessionLabelMask}><span className={css.newSessionContent}>
          {newSessionIcon}
          {wide && <span className={clsx(css.newSessionLabel, css.wide)}>{t('session.new')}</span>}
        </span></span>
        {wide && newShortcut !== undefined && newShortcut.keys.length > 0 && <span className={css.newSessionShortcut} aria-hidden="true">
          <ShortcutKeys keys={newShortcut.keys} />
        </span>}
      </button>
    </Tooltip>
  )

  const newSessionRow = canStartSession ? (
    <div className={css.newSessionRow}>
      {renderSlot('sidebar.session.action', { wide }, { children: newSessionButton })}
    </div>
  ) : null

  const fallbackMark = buildVersion === undefined
    ? <FishLogo size={24} />
    : <span className={css.copyVersion} data-copy-version onClick={copyVersion(buildVersion)}><FishLogo size={24} /></span>
  const fallbackName = buildVersion === undefined
    ? <span className={css.fallbackBrandName}>{t('brand.localBuild')}</span>
    : (
      <span className={clsx(css.localBuildBrand, css.copyVersion)} data-copy-version onClick={copyVersion(buildVersion)}>
        <span className={css.localBuildTitle}>{t('brand.localBuild')}</span>
        <span className={css.buildVersion}>{buildVersion}</span>
      </span>
    )
  const brandIdentity = (
    <span className={css.brandIdentity} aria-hidden="true">
      <span className={css.brandMark}>
        {renderSlot('sidebar.brand.mark', { size: 24 }, { fallback: fallbackMark })}
      </span>
      <span className={css.brandName}>
        {renderSlot('sidebar.brand.name', {}, { fallback: fallbackName })}
      </span>
    </span>
  )
  const expandedBrand = darwinDesktop || !canStartSession
    ? <span className={clsx(css.brand, css.wide)}>{brandIdentity}</span>
    : (
      <button
        type="button"
        className={clsx(css.brand, css.wide)}
        aria-label={t('session.new.label')}
        aria-keyshortcuts={newShortcut?.aria}
        onClick={(event) => {
          if ((event.target as Element).closest('[data-copy-version]') !== null) return
          openNewSession()
        }}
      >
        {brandIdentity}
      </button>
    )

  const logoRow = (
    <div className={css.logoRow} data-window-drag>
      {wide && expandedBrand}
      {collapsedWindowsCaption && toggle}
    </div>
  )

  const expandSidebar = (): void => { if (collapsed) toggleSidebar() }
  const rootWidthStyle = wide ? { width: !drawer && collapsed ? lastWideWidth.current : width } : undefined

  const renderPanel = (panel: SidebarPanelMetadata, opts: { railIcon: boolean; featuredCompanion?: boolean }) => (
    <PanelRow
      key={panel.id}
      id={panel.id}
      label={panel.label}
      wide={!opts.railIcon}
      railIcon={opts.railIcon}
      featuredCompanion={opts.featuredCompanion ?? false}
      unpinLabel={t('panels.unpin', { name: panel.label })}
      unpinTooltip={t('panels.unpinTooltip')}
      canUnpin={hasEntryActions && panel.id !== FIXED_PANEL_ID}
      setPinned={setPinned}
      usePanelInfo={usePanelInfo}
      selectPanel={selectPanel}
      trackEntryClick={trackEntryClick}
      renderFactorySlot={renderFactorySlot}
    />
  )

  return (
    <div
      ref={column}
      onFocusCapture={(event) => { sidebarFocus.current = event.target }}
      onBlurCapture={(event) => {
        const next = event.relatedTarget instanceof Node ? event.relatedTarget : null
        if (next === null || column.current?.contains(next)) return
        const doc = column.current?.ownerDocument ?? document
        const controlled = sidebarFocus.current?.getAttribute('aria-controls')?.split(/\s+/) ?? []
        if (controlled.some(id => doc.getElementById(id)?.contains(next))) return
        sidebarFocus.current = null
      }}
      role={drawer ? 'dialog' : undefined}
      data-shortcut-modal={drawer ? 'sidebar' : undefined}
      aria-modal={drawer && !collapsed ? true : undefined}
      aria-label={drawer ? t('navigation.label') : undefined}
      tabIndex={drawer ? -1 : undefined}
      className={clsx(
        css.root,
        !collapsedWindowsCaption && css.twoPane,
        !wide && css.collapsed,
        !wide && animateRail.current && css.railIn,
        !drawer && collapsed && wide && css.fading,
        !pointerInside && css.quietBars,
      )}
      style={rootWidthStyle}
      data-sidebar-animating={animating || undefined}
      onPointerEnter={trackPointer}
      onPointerMove={trackPointer}
      onPointerLeave={() => { setPointerInside(false) }}
    >
      {mobileDrawer && (
        <div className={css.drawerHeader}>
          {expandedBrand}
          {toggle}
        </div>
      )}
      {collapsedWindowsCaption ? null : (
        <div className={css.railTop}>
          {!darwinDesktop && !mobileDrawer && toggle}
          <Tooltip label={t('panels.home')} delayMs={500} side="right" portal={drawer}>
            <button
              type="button"
              className={clsx(css.railHome, activePanelId === null && css.railHomeActive)}
              aria-label={t('panels.home')}
              aria-current={activePanelId === null ? 'page' : undefined}
              onClick={() => { selectPanel(null) }}
            >
              <span className={css.railHomeCircle} aria-hidden="true">
                <HomeGlyph />
              </span>
            </button>
          </Tooltip>
          {panels.length > 0 && (
            <nav className={clsx(css.panelList, css.railPanelList)} aria-label={t('panels.label')}>
              {railPanels.map(panel => renderPanel(panel, { railIcon: true }))}
              {hasEntryActions && (
                <PanelMoreMenu
                  wide={false}
                  railIcon
                  label={t('panels.more')}
                  entries={panels.filter(({ id }) => id !== FIXED_PANEL_ID)
                    .map(({ id, label }) => ({ id, label, pinned: !unpinned.includes(id), active: id === activePanelId }))}
                  onOpen={openPanel}
                  onPinnedChange={setPinned}
                  trackEntryClick={trackEntryClick}
                  renderSlot={renderSlot}
                />
              )}
            </nav>
          )}
          {!wide && <span className={css.railDivider} aria-hidden="true" />}
          {!wide && companionPanel !== undefined && renderPanel(companionPanel, { railIcon: true, featuredCompanion: true })}
        </div>
      )}

      <div className={css.sidebarBody}>
        {wide && darwinDesktop && <div className={css.topStrip} data-window-drag={!collapsed || drawer || undefined}>{toggle}</div>}
        {!mobileDrawer && (wide || collapsedWindowsCaption) && logoRow}
        {newSessionRow}
        {wide && companionPanel !== undefined && renderPanel(companionPanel, { railIcon: false, featuredCompanion: true })}
        <div className={css.scrollRegion}>
          <div
            ref={scrollHandoff.bindViewportRef}
            className={css.scrollArea}
            data-sidebar-scrollport={wide ? '' : undefined}
          >
            <div className={clsx(css.regionArea, !wide && !collapsedWindowsCaption && css.railRegion)}>
              {renderSlot('sidebar.workspaces', { wide, expandSidebar }, { hookContext: sectionHookContext })}
            </div>
          </div>
          <span className={css.scrollFade} aria-hidden="true" />
        </div>
      </div>

      {collapsedWindowsCaption ? (
        <div className={css.footArea}>
          <div className={css.footerActions}>{renderSlot('sidebar.footer.action', { wide: false })}</div>
          <div className={css.settingsArea}>{renderSlot('sidebar.settings', { wide: false })}</div>
        </div>
      ) : (
        <div className={clsx(css.footArea, css.railBottom)}>
          <div className={css.footerActions}>
            {renderSlot('sidebar.footer.action', { wide: false })}
          </div>
          <div className={css.settingsArea}>
            {renderSlot('sidebar.settings', { wide: false })}
          </div>
        </div>
      )}

      {copiedToast !== null && (
        <Toast key={copiedToast} tone="success" text={t('version.copied')} onDone={clearCopiedToast} />
      )}
    </div>
  )
}
