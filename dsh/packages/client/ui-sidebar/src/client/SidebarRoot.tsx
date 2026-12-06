/**
 * Sidebar shell: Codex-inspired two-pane column with a persistent 56px Icon
 * Rail that stays pixel-locked across expanded and collapsed states.
 *
 * - Persistent 56px Icon Rail (same DOM position, width, icon sizes, and order
 *   in both expanded and collapsed states — zero jump on toggle):
 *   Top: Sidebar toggle, Home circle (`selectPanel(null)`), pinned global panel
 *   icons (`sidebar.panellist` excluding the featured Companion row), More menu.
 *   Collapsed-only extras below a hairline divider: New Session icon, pink-heart
 *   Companion icon, and `sidebar.workspaces` rail icons.
 *   Bottom: icon-only `sidebar.footer.action` + `sidebar.settings`.
 * - Expanded Workspace Drawer (`.sidebarBody`, slides/fades away on collapse):
 *   Clean `Avenlo` wordmark, flat borderless New Session row, featured pink-heart
 *   Companion (`搭子`) row when pinned, and full-height `sidebar.workspaces`.
 */
import { useEffect, useRef, useState } from 'react'
import clsx from 'clsx'
import {
  FishLogo, IconAppsAddOutlineRegular, IconNewChatOutlineMedium, IconNewChatOutlineRegular, IconPanelLeftOutlineRegular,
  isDarwinDesktop, Menu, ShortcutKeys, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  SidebarPanelActionsOwnerProps, SidebarPanelMetadata, SidebarRootComponentProps, SidebarRootInjected, SidebarSectionOwnerProps,
} from './contract/slots.ts'
import { FIXED_PANEL_ID } from './panel-pins.ts'
import css from './SidebarRoot.module.css'

/** Wide-content unmount delay; matches the 150ms wide-content fade-out. */
const COLLAPSE_SETTLE_MS = 150

/** How long the column's scrollbars stay drawn after the pointer leaves it. */
const SCROLLBAR_LINGER_MS = 2000

/** Featured Companion panel id displayed with a soft rose heart icon. */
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
    <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
      <path
        fill="currentColor"
        d="M12 3.2 4 9.7V19.5a1.5 1.5 0 0 0 1.5 1.5H10v-5.5h4V21h4.5a1.5 1.5 0 0 0 1.5-1.5V9.7z"
      />
    </svg>
  )
}

function CompanionHeartGlyph({ size = 15 }: { readonly size?: number }) {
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
  & Pick<InjectFace<SidebarRootInjected>, 'selectPanel' | 'trackEntryClick'>
  & PropsRenderSlots<'sidebar.panellist'>
  & { readonly railIcon?: boolean; readonly featuredCompanion?: boolean }

/** Analytics category of an official panel; other panels are never reported. */
function officialEntry(id: string): 'plugin' | 'cron' | undefined {
  if (id === 'plugins') return 'plugin'
  return id === 'schedules' ? 'cron' : undefined
}

/** Each panel row subscribes only to its own selection state. */
function PanelRow({
  id, label, wide, railIcon = false, featuredCompanion = false,
  usePanelInfo, selectPanel, trackEntryClick, renderSlot,
}: PanelRowProps) {
  const active = usePanelInfo(info => info.activePanelId === id)
  const iconOnly = railIcon || !wide
  return (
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
        aria-current={active ? 'page' : undefined}
        onClick={() => {
          const entry = officialEntry(id)
          if (entry !== undefined) trackEntryClick({ menu_name: entry, position: 'sidebar' })
          selectPanel(id)
        }}
      >
        <span className={clsx(css.panelGlyph, featuredCompanion && css.companionGlyph)} aria-hidden="true">
          {featuredCompanion
            ? <CompanionHeartGlyph size={iconOnly ? 17 : 15} />
            : renderSlot('sidebar.panellist', { size: 17, active }, { only: id })}
        </span>
        {!iconOnly && (
          <span className={clsx(css.panelTitle, css.wide)}>
            {label}
          </span>
        )}
      </button>
    </Tooltip>
  )
}

type PanelMoreMenuProps =
  Pick<SidebarSectionOwnerProps, 'wide'>
  & Omit<SidebarPanelActionsOwnerProps, 'onDismiss'>
  & PropsRenderSlots<'sidebar.panellist.actions'>
  & Pick<InjectFace<SidebarRootInjected>, 'trackEntryClick'>
  & { readonly label: string; readonly railIcon?: boolean }

/** The panel list's More launcher: persistent 34px icon button inside the 56px rail. */
function PanelMoreMenu({
  wide, railIcon = false, label, entries, onOpen, onPinnedChange, trackEntryClick, renderSlot,
}: PanelMoreMenuProps) {
  const [open, setOpen] = useState(false)
  const onDismiss = (): void => { setOpen(false) }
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
              <IconAppsAddOutlineRegular size={17} />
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
 * Render the sidebar column shell.
 * @param props - composed slot props (runtime share + injected callbacks, contract/slots.ts).
 * @returns the sidebar element tree.
 */
export function SidebarRoot({
  collapsed,
  width,
  startSession,
  toggleSidebar,
  selectPanel,
  setPinned,
  trackEntryClick,
  usePanels,
  useEntryPins,
  useEntryActions,
  useShortcuts,
  usePanelInfo,
  t,
  renderSlot,
}: SidebarRootComponentProps) {
  const panels = usePanels(snapshot => snapshot)
  const unpinned = useEntryPins(ids => ids)
  const activePanelId = usePanelInfo(info => info.activePanelId)
  const hasEntryActions = useEntryActions(registered => registered)
  const shortcut = useShortcuts(rows => rows.find(row => row.id === 'sidebar.left.toggle'))
  const newShortcut = useShortcuts(rows => rows.find(row => row.id === 'session.new'))
  const toggleLabel = collapsed ? t('toggle.open') : t('toggle.collapse')
  const [settled, setSettled] = useState(collapsed)
  useEffect(() => {
    if (!collapsed) { setSettled(false); return }
    const timer = window.setTimeout(() => { setSettled(true) }, COLLAPSE_SETTLE_MS)
    return () => { window.clearTimeout(timer) }
  }, [collapsed])
  const windowsTitlebar = document.documentElement.hasAttribute('data-windows-titlebar')
  const wide = windowsTitlebar ? !collapsed : !collapsed || !settled
  const openNewSession = (): void => {
    trackEntryClick({ menu_name: 'new_session', position: windowsTitlebar && collapsed ? 'titlebar' : 'sidebar' })
    startSession()
  }
  const captionTooltipSide = windowsTitlebar ? 'bottom' : 'right'
  const lastWideWidth = useRef(width)
  if (!collapsed) lastWideWidth.current = width

  const everWide = useRef(!collapsed)
  if (!collapsed) everWide.current = true

  const column = useRef<HTMLDivElement>(null)
  const [pointerInside, setPointerInside] = useState(false)
  const lingerTimer = useRef<number | undefined>(undefined)
  const armLinger = (): void => {
    if (lingerTimer.current !== undefined) return
    lingerTimer.current = window.setTimeout(() => {
      lingerTimer.current = undefined
      setPointerInside(false)
    }, SCROLLBAR_LINGER_MS)
  }
  const cancelLinger = (): void => {
    window.clearTimeout(lingerTimer.current)
    lingerTimer.current = undefined
  }
  useEffect(() => {
    if (!pointerInside) return
    const onMove = (event: PointerEvent): void => {
      const rect = column.current?.getBoundingClientRect()
      /* v8 ignore next -- the listener only exists while the column is mounted and revealed. */
      if (rect === undefined) return
      const inside = event.clientX >= rect.left && event.clientX < rect.right
        && event.clientY >= rect.top && event.clientY < rect.bottom
      if (inside) cancelLinger()
      else armLinger()
    }
    document.addEventListener('pointermove', onMove)
    return () => {
      document.removeEventListener('pointermove', onMove)
      cancelLinger()
    }
  }, [pointerInside])

  const buildVersion = localBuildVersion()
  const darwinDesktop = isDarwinDesktop()

  const pinnedPanels = panels.filter(({ id }) => id === FIXED_PANEL_ID || !unpinned.includes(id))
  const companionPanel = pinnedPanels.find(({ id }) => id === COMPANION_PANEL_ID)
  const railPanels = pinnedPanels.filter(({ id }) => id !== COMPANION_PANEL_ID)

  const toggle = (
    <Tooltip label={toggleLabel} shortcutKeys={shortcut?.keys} delayMs={500} side={captionTooltipSide}>
      <button
        type="button"
        className={clsx(css.iconButton, css.toggle, !windowsTitlebar && !darwinDesktop && css.railToggle)}
        aria-label={toggleLabel}
        aria-keyshortcuts={shortcut?.aria}
        onClick={() => { toggleSidebar() }}
      >
        <IconPanelLeftOutlineRegular className={css.panelIcon} size={windowsTitlebar ? 16 : 17} />
        {!wide && renderSlot('sidebar.toggle.badge', {})}
      </button>
    </Tooltip>
  )

  const moreMenuProps = {
    label: t('panels.more'),
    entries: panels.filter(({ id }) => id !== FIXED_PANEL_ID)
      .map(({ id, label }) => ({ id, label, pinned: !unpinned.includes(id), active: id === activePanelId })),
    onOpen: (id: string) => {
      const entry = officialEntry(id)
      if (entry !== undefined) trackEntryClick({ menu_name: entry, position: 'sidebar_more' })
      const panel = panels.find(candidate => candidate.id === id)
      if (panel !== undefined) selectPanel(panel.id)
    },
    onPinnedChange: setPinned,
    trackEntryClick,
    renderSlot,
  }

  const topStrip = darwinDesktop ? <div className={css.topStrip} data-window-drag>{toggle}</div> : null

  const newSessionControl = (
    <Tooltip label={t('session.new.label')} shortcutKeys={newShortcut?.keys} delayMs={500} side={captionTooltipSide} disabled={wide}>
      <button
        type="button"
        className={clsx(css.newSession, !wide && !windowsTitlebar && css.railNewSession)}
        aria-label={t('session.new.label')}
        aria-keyshortcuts={newShortcut?.aria}
        onClick={openNewSession}
      >
        <span className={css.newSessionLabelMask}><span className={css.newSessionContent}>
          {wide
            ? <IconNewChatOutlineMedium size={15} />
            : <IconNewChatOutlineRegular size={windowsTitlebar ? 16 : 17} />}
          {wide && <span className={clsx(css.newSessionLabel, css.wide)}>{t('session.new')}</span>}
        </span></span>
        {wide && newShortcut !== undefined && newShortcut.keys.length > 0 && <span className={css.newSessionShortcut} aria-hidden="true">
          <ShortcutKeys keys={newShortcut.keys} />
        </span>}
      </button>
    </Tooltip>
  )

  const brandIdentity = (
    <span className={css.brandIdentity} aria-hidden="true">
      <span className={css.brandMark}>
        {renderSlot('sidebar.brand.mark', { size: 24 }, { fallback: <FishLogo size={24} /> })}
      </span>
      <span className={css.brandName}>
        {renderSlot('sidebar.brand.name', {}, {
          fallback: buildVersion === undefined
            ? <span className={css.fallbackBrandName}>{t('brand.localBuild')}</span>
            : (
              <span className={css.localBuildBrand}>
                <span className={css.localBuildTitle}>{t('brand.localBuild')}</span>
                <span className={css.buildVersion}>{buildVersion}</span>
              </span>
            ),
        })}
      </span>
    </span>
  )

  const collapsedWindowsCaption = windowsTitlebar && !wide

  const logoRow = (
    <div className={css.logoRow} data-window-drag>
      {wide && (darwinDesktop
        ? <span className={clsx(css.brand, css.wide)}>{brandIdentity}</span>
        : (
          <button
            type="button"
            className={clsx(css.brand, css.wide)}
            aria-label={t('session.new.label')}
            aria-keyshortcuts={newShortcut?.aria}
            onClick={openNewSession}
          >
            {brandIdentity}
          </button>
        ))}
      {collapsedWindowsCaption && toggle}
    </div>
  )

  return (
    <div
      ref={column}
      className={clsx(
        css.root,
        css.twoPane,
        !wide && css.collapsed,
        !wide && everWide.current && css.railIn,
        collapsed && wide && css.fading,
        !pointerInside && css.quietBars,
      )}
      style={wide ? { width: collapsed ? lastWideWidth.current : width } : undefined}
      onPointerEnter={() => {
        cancelLinger()
        setPointerInside(true)
      }}
      onPointerLeave={() => { armLinger() }}
    >
      {/* Persistent 56px left icon rail: identical position, width, spacing,
          and icons across expanded & collapsed states (0px shift on toggle). */}
      {collapsedWindowsCaption ? (
        <>
          {logoRow}
          {newSessionControl}
        </>
      ) : (
        <div className={css.iconRail}>
          <div className={css.railTop}>
            {!darwinDesktop && toggle}
            <Tooltip label={t('panels.home')} delayMs={500} side="right">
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
                {railPanels.map(({ id, label }) => (
                  <PanelRow
                    key={id}
                    id={id}
                    label={label}
                    wide={false}
                    railIcon
                    usePanelInfo={usePanelInfo}
                    selectPanel={selectPanel}
                    trackEntryClick={trackEntryClick}
                    renderSlot={renderSlot}
                  />
                ))}
                {hasEntryActions && (
                  <PanelMoreMenu wide={false} railIcon {...moreMenuProps} />
                )}
              </nav>
            )}
          </div>
          <div className={clsx(css.footArea, css.railBottom)}>
            <div className={css.footerActions}>
              {renderSlot('sidebar.footer.action', { wide: false })}
            </div>
            <div className={css.settingsArea}>
              {renderSlot('sidebar.settings', { wide: false })}
            </div>
          </div>
        </div>
      )}

      {/* Workspace drawer beside the persistent 56px icon rail (unmounts on collapse settle). */}
      {wide && (
        <div className={css.sidebarBody}>
          {topStrip}
          {logoRow}
          {newSessionControl}
          {companionPanel !== undefined && (
            <PanelRow
              id={companionPanel.id}
              label={companionPanel.label}
              wide
              featuredCompanion
              usePanelInfo={usePanelInfo}
              selectPanel={selectPanel}
              trackEntryClick={trackEntryClick}
              renderSlot={renderSlot}
            />
          )}
          <div className={css.regionArea}>
            {renderSlot('sidebar.workspaces', {
              wide: true,
              expandSidebar: () => { if (collapsed) toggleSidebar() },
            })}
          </div>
        </div>
      )}
    </div>
  )
}
