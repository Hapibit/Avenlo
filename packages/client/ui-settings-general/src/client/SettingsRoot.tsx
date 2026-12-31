/**
 * Renders the Settings trigger and modal around registered sections. Mount only the active onboarding step
 * and leave its dialog to the step so pending decisions show no empty panel.
 * @see [Onboarding steps](../../README.md#onboarding-steps)
 */
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import clsx from 'clsx'
import {
  ConnectionIndicator, Tooltip, useModalLayer,
  IconAgentPresetOutlineMedium, IconArchiveOutlineMedium, IconCloseOutlineRegular, IconDataOutlineMedium,
  IconRemoteConnectionOutlineMedium, IconSettingsOutlineMedium, IconUserOutlineMedium,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ConnectionIndicatorState } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SettingsRootComponentProps, SettingsSectionRow } from './shell-contract.ts'
import css from './SettingsRoot.module.css'
import { DesktopUpdateIndicator } from './DesktopUpdateIndicator.tsx'

const RECOVERY_CONFIRMATION_MS = 2_000

/** Minimum visible time for the connecting pill; shorter attempts read as flicker. */
const CONNECTING_MIN_VISIBLE_MS = 800

/** Scroll a nav cell into view when the host implements `scrollIntoView` (jsdom omits it). */
function scrollNavCellIntoView(button: HTMLButtonElement | undefined): void {
  if (button !== undefined && typeof button.scrollIntoView === 'function') {
    button.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }
}

/** Nav glyph by section id; unknown ids fall back to the settings gear. */
function navIcon(id: string) {
  if (id === 'account') return <IconUserOutlineMedium size={16} />
  if (id === 'models') return <IconDataOutlineMedium size={16} />
  if (id === 'agent-presets') return <IconAgentPresetOutlineMedium size={16} />
  if (id === 'archived-sessions') return <IconArchiveOutlineMedium size={16} />
  if (id === 'remote-connection') return <IconRemoteConnectionOutlineMedium size={16} />
  return <IconSettingsOutlineMedium size={16} />
}

type SettingsNavGroup = {
  id: string
  order: number
  label: string
  iconId: string
  sections: readonly SettingsSectionRow[]
}

const GENERAL_GROUP_ORDER = ['general', 'agent-presets', 'remote-connection', 'archived-sessions'] as const
const COMPANION_GROUP_ORDER = ['avenlo-voice', 'avenlo-pet', 'avenlo-observation'] as const
const KNOWLEDGE_MEMORY_GROUP_ORDER = ['avenlo-memory', 'avenlo-knowledge'] as const

type GroupSpec = {
  id: string
  memberIds: readonly string[]
  label: (members: readonly SettingsSectionRow[], t: SettingsRootComponentProps['t']) => string
  iconFallback: string
}

const CONSUMER_GROUPS: readonly GroupSpec[] = [
  {
    id: 'general',
    memberIds: GENERAL_GROUP_ORDER,
    label: (members, t) => members.find(m => m.id === 'general')?.label ?? t('general.nav'),
    iconFallback: 'general',
  },
  {
    id: 'companion-hub',
    memberIds: COMPANION_GROUP_ORDER,
    label: (_members, t) => t('group.companion'),
    iconFallback: 'avenlo-voice',
  },
  {
    id: 'knowledge-memory-hub',
    memberIds: KNOWLEDGE_MEMORY_GROUP_ORDER,
    label: (_members, t) => t('group.knowledgeMemory'),
    iconFallback: 'avenlo-memory',
  },
]

function orderByCanonicalIds(members: readonly SettingsSectionRow[], order: readonly string[]): SettingsSectionRow[] {
  const rank = new Map<string, number>(order.map((id, index) => [id, index]))
  return [...members].sort((a, b) => (rank.get(a.id) ?? order.length) - (rank.get(b.id) ?? order.length))
}

/**
 * Group registered settings sections into at most 4 top-level consumer categories once Avenlo sections are mounted.
 * Single-section groups and minimal non-Avenlo registrations stay flat so upstream contracts and tests keep exact labels/ids.
 */
function buildSettingsNavGroups(
  rows: readonly SettingsSectionRow[],
  t: SettingsRootComponentProps['t'],
): SettingsNavGroup[] {
  const hasAvenloSections = rows.some(row => row.id.startsWith('avenlo-'))
  if (!hasAvenloSections) {
    return rows.map(row => ({ id: row.id, order: row.order, label: row.label, iconId: row.id, sections: [row] }))
  }
  const claimed = new Map<string, GroupSpec>()
  for (const spec of CONSUMER_GROUPS) {
    for (const memberId of spec.memberIds) claimed.set(memberId, spec)
  }
  const buckets = new Map<string, SettingsSectionRow[]>()
  const standalone: SettingsNavGroup[] = []
  for (const row of rows) {
    const spec = claimed.get(row.id)
    if (spec === undefined) {
      standalone.push({ id: row.id, order: row.order, label: row.label, iconId: row.id, sections: [row] })
      continue
    }
    const list = buckets.get(spec.id)
    if (list === undefined) buckets.set(spec.id, [row])
    else list.push(row)
  }
  const grouped: SettingsNavGroup[] = []
  for (const spec of CONSUMER_GROUPS) {
    const members = buckets.get(spec.id)
    if (members === undefined || members.length === 0) continue
    const ordered = orderByCanonicalIds(members, spec.memberIds)
    const first = ordered[0]
    if (first === undefined) continue
    const minOrder = Math.min(...ordered.map(m => m.order))
    if (ordered.length === 1) {
      grouped.push({ id: first.id, order: minOrder, label: first.label, iconId: first.id, sections: ordered })
    } else {
      const iconId = ordered.some(m => m.id === spec.iconFallback) ? spec.iconFallback : first.id
      grouped.push({ id: spec.id, order: minOrder, label: spec.label(ordered, t), iconId, sections: ordered })
    }
  }
  return [...grouped, ...standalone].sort((a, b) => a.order - b.order)
}

type PanelProps = {
  rows: readonly SettingsSectionRow[]
  renderSlot: SettingsRootComponentProps['renderSlot']
  renderFactorySlot: SettingsRootComponentProps['renderFactorySlot']
  t: SettingsRootComponentProps['t']
  activeId: string | undefined
  onSelect: (id: string) => void
  onClose: () => void
}

/**
 * Modal layer the root places in the application document's body: full-viewport
 * mask + centered panel. Close paths: the header button, a mask click, and
 * document-level Escape (mounted only while open, so the listener lifetime is
 * the panel's).
 */
function SettingsPanel({ rows, renderSlot, renderFactorySlot, t, activeId, onSelect, onClose }: PanelProps) {
  // Opened without a requested section, the panel shows the first row and keeps showing that section when another
  // row registers ahead of it, as the account section does once a sign-in completes.
  const [openedOn] = useState(() => rows[0]?.id)
  const wanted = activeId ?? openedOn
  // Entries can unmount underneath the wanted id, so the render-time
  // projection falls back to the first row when the id is gone.
  const active = rows.find(r => r.id === wanted)?.id ?? rows[0]?.id
  const groups = useMemo(() => buildSettingsNavGroups(rows, t), [rows, t])
  const activeGroup = active === undefined
    ? undefined
    : groups.find(group => group.sections.some(section => section.id === active))
  const showSubTabs = activeGroup !== undefined && activeGroup.sections.length >= 2
  const titleId = useId()
  const subTabBaseId = useId()

  const panel = useRef<HTMLDivElement>(null)
  const optionsRef = useRef<HTMLDivElement>(null)
  const navButtons = useRef(new Map<string, HTMLButtonElement>())
  const tabButtons = useRef(new Map<string, HTMLButtonElement>())
  const lastActiveByGroup = useRef(new Map<string, string>())
  useModalLayer(panel, true, onClose)

  useEffect(() => {
    if (active === undefined || activeGroup === undefined) return
    lastActiveByGroup.current.set(activeGroup.id, active)
    scrollNavCellIntoView(navButtons.current.get(activeGroup.id))
  }, [active, activeGroup])

  useLayoutEffect(() => {
    if (optionsRef.current !== null) optionsRef.current.scrollTop = 0
  }, [active])

  const handleGroupClick = (group: SettingsNavGroup): void => {
    const first = group.sections[0]
    if (first === undefined) return
    if (group.sections.length === 1) {
      onSelect(first.id)
      return
    }
    const remembered = lastActiveByGroup.current.get(group.id)
    const target = group.sections.find(section => section.id === remembered)?.id ?? first.id
    onSelect(target)
  }

  const handleSubTabKeyDown = (event: KeyboardEvent<HTMLDivElement>, sections: readonly SettingsSectionRow[]): void => {
    const currentIndex = sections.findIndex(section => section.id === active)
    if (currentIndex < 0) return
    let nextIndex: number | undefined
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % sections.length
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + sections.length) % sections.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = sections.length - 1
    if (nextIndex === undefined) return
    const target = sections[nextIndex]
    if (target === undefined) return
    event.preventDefault()
    onSelect(target.id)
    tabButtons.current.get(target.id)?.focus()
  }

  const activeTabId = showSubTabs && active !== undefined ? `${subTabBaseId}-tab-${active}` : undefined
  const activeTabPanelId = showSubTabs ? `${subTabBaseId}-panel-${activeGroup.id}` : undefined

  // Portalled beside #root like the Modal primitive: a covering surface mounted
  // inside the root would precede the columns' chrome in document order, so a
  // chrome row that declares window drag after it would override its subtraction.
  return (
    <div className={css.overlay} role="presentation">
      <div className={css.mask} aria-hidden="true" onClick={onClose} />
      <div ref={panel} tabIndex={-1} data-shortcut-modal="settings" className={css.panel} role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <nav className={css.nav}>
          <div className={css.navTitle} id={titleId} tabIndex={-1}
            data-modal-autofocus={active === undefined ? '' : undefined}>{renderSlot('settings.header', {})}</div>
          <div className={css.navList}>
            {groups.map((group) => {
              const isActive = activeGroup?.id === group.id
              return (
                <button
                  key={group.id}
                  ref={(node) => {
                    if (node === null) navButtons.current.delete(group.id)
                    else navButtons.current.set(group.id, node)
                  }}
                  type="button"
                  className={clsx(css.navCell, isActive && css.active)}
                  aria-current={isActive ? 'true' : undefined}
                  data-modal-autofocus={isActive ? '' : undefined}
                  onFocus={(event) => { scrollNavCellIntoView(event.currentTarget) }}
                  onClick={() => { handleGroupClick(group) }}
                >
                  <span className={css.navIcon} aria-hidden="true">
                    {renderSlot('settings.section.icon', { size: 16, active: isActive }, {
                      only: group.iconId, fallback: navIcon(group.iconId),
                    })}
                  </span>
                  <span className={css.navLabel}>{group.label}</span>
                </button>
              )
            })}
          </div>
        </nav>
        <div className={css.content}>
          <div className={css.header}>
            <div className={css.actions}>{renderSlot('settings.action', {})}</div>
            <button type="button" className={css.close} onClick={onClose}>
              <IconCloseOutlineRegular size={14} />
              <span className={css.hiddenLabel}>{renderSlot('settings.close', {})}</span>
            </button>
          </div>
          <div ref={optionsRef} className={css.options}>
            {showSubTabs && (
              <div
                className={css.subTabBar}
                role="tablist"
                aria-label={activeGroup.label}
                onKeyDown={(event) => { handleSubTabKeyDown(event, activeGroup.sections) }}
              >
                {activeGroup.sections.map((section) => {
                  const selected = section.id === active
                  return (
                    <button
                      key={section.id}
                      id={`${subTabBaseId}-tab-${section.id}`}
                      ref={(node) => {
                        if (node === null) tabButtons.current.delete(section.id)
                        else tabButtons.current.set(section.id, node)
                      }}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      aria-controls={activeTabPanelId}
                      tabIndex={selected ? 0 : -1}
                      className={clsx(css.subTab, selected && css.subTabActive)}
                      onClick={() => { onSelect(section.id) }}
                    >
                      {section.id === 'general' && activeGroup.id === 'general' ? t('general.subTab') : section.label}
                    </button>
                  )
                })}
              </div>
            )}
            {active !== undefined && (
              showSubTabs ? (
                <div
                  role="tabpanel"
                  id={activeTabPanelId}
                  aria-labelledby={activeTabId}
                  className={css.subTabPanel}
                >
                  {renderFactorySlot('settings.section.view', { id: active, close: onClose })}
                </div>
              ) : (
                renderFactorySlot('settings.section.view', { id: active, close: onClose })
              )
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

/**
 * Render the settings trigger and panel.
 * @param props - composed slot props (contract/slots.ts).
 * @returns the settings shell element tree.
 */
export function SettingsRoot(props: SettingsRootComponentProps) {
  const {
    wide, reconnect, useConnectionState, useSections, useOnboardingSteps, useSessions, renderSlot, renderFactorySlot, t,
    useDesktopUpdate, openDesktopUpdate, useStore, actions, useShortcuts, useDocumentPortal,
  } = props
  const Portal = useDocumentPortal()
  const { open, activeId } = useStore(state => state)
  const shortcut = useShortcuts(rows => rows.find(row => row.id === 'settings.open'))
  const { close, openSection } = actions
  const [requestedOnboarding, setRequestedOnboarding] = useState<string | undefined>()
  const [completedOnboarding, setCompletedOnboarding] = useState<ReadonlySet<string>>(() => new Set())
  const [showRecovery, setShowRecovery] = useState(false)
  const [holdConnecting, setHoldConnecting] = useState(false)
  const connectingShownAt = useRef<number | undefined>(undefined)

  // The ledger tick keeps the nav rows fresh: registrants re-register with
  // freshly localized text on locale change, and the trigger/header/close
  // seats re-render through their own outlets' subscriptions.
  const rows = useSections(s => s)
  const desktopUpdate = useDesktopUpdate(state => state)
  const connectionState = useConnectionState(state => state)
  const previousConnectionState = useRef(connectionState)
  const onboardingSteps = useOnboardingSteps(s => s)
  const onboardingActive = useSessions((state) => {
    const main = Object.values(state.byId)
      .find(session => (session.retainedBy.mainView ?? 0) > 0)
    return state.phase === 'ready' && (main === undefined || main.blank)
  })
  const onboardingStep = requestedOnboarding !== undefined
    ? onboardingSteps.find(step => step.id === requestedOnboarding)
    : onboardingActive
      ? onboardingSteps.find(step => !completedOnboarding.has(step.id))
      : undefined

  useEffect(() => {
    if (onboardingActive) return
    setCompletedOnboarding(new Set())
  }, [onboardingActive])

  const onboardingStepSeen = useRef(onboardingStep)
  // An onboarding step owns the viewport and marks `#root` inert. The panel portals
  // beside `#root`, outside that mark, so a step that appears while the panel is open
  // takes the panel down rather than leaving it focusable behind the onboarding mask.
  useEffect(() => {
    const appeared = onboardingStepSeen.current === undefined && onboardingStep !== undefined
    onboardingStepSeen.current = onboardingStep
    if (appeared && open) close()
  }, [onboardingStep, open, close])

  useLayoutEffect(() => {
    const previous = previousConnectionState.current
    previousConnectionState.current = connectionState
    if (connectionState !== 'connected') {
      setShowRecovery(false)
      return
    }
    if (previous !== 'disconnected' && previous !== 'connecting') return
    setShowRecovery(true)
  }, [connectionState])

  // The confirmation window starts when the recovered pill becomes visible,
  // which the connecting minimum-visible hold can delay past the transition.
  useLayoutEffect(() => {
    if (!showRecovery || holdConnecting) return
    const timeout = window.setTimeout(() => { setShowRecovery(false) }, RECOVERY_CONFIRMATION_MS)
    return () => { window.clearTimeout(timeout) }
  }, [showRecovery, holdConnecting])

  useLayoutEffect(() => {
    if (connectionState === 'connecting') {
      connectingShownAt.current = Date.now()
      return
    }
    const shownAt = connectingShownAt.current
    if (shownAt === undefined) return
    connectingShownAt.current = undefined
    const remaining = CONNECTING_MIN_VISIBLE_MS - (Date.now() - shownAt)
    if (remaining <= 0) return
    setHoldConnecting(true)
    const timeout = window.setTimeout(() => { setHoldConnecting(false) }, remaining)
    return () => {
      window.clearTimeout(timeout)
      setHoldConnecting(false)
    }
  }, [connectionState])

  const completeOnboardingStep = useCallback((id: string) => {
    setRequestedOnboarding(undefined)
    setCompletedOnboarding((previous) => {
      if (previous.has(id)) return previous
      return new Set([...previous, id])
    })
  }, [])

  let connectionIndicator: ConnectionIndicatorState | undefined
  if (connectionState === 'connecting' || holdConnecting) {
    connectionIndicator = 'connecting'
  } else if (connectionState === 'disconnected') {
    connectionIndicator = 'disconnected'
  } else if (showRecovery) {
    connectionIndicator = 'recovered'
  }

  const openSettings = (sectionId?: string): void => {
    if (sectionId === undefined) actions.open()
    else actions.openSection(sectionId)
  }

  return (
    <>
      <div className={css.noticeRow} hidden={!wide}><div className={css.notice}>{renderSlot('settings.notice', { openSettings })}</div></div>
      <div className={clsx(css.triggerRow, !wide && css.railRow)}>
        {renderSlot('settings.launcher', {
          wide, settingsOpen: open, openSettings,
          ...(shortcut?.keys.length ? { settingsShortcut: { keys: shortcut.keys, aria: shortcut.aria } } : {}),
          openOnboarding: (id) => { close(); setRequestedOnboarding(id) },
        }, { fallback: <Tooltip disabled={open} label={t('trigger')} shortcutKeys={shortcut?.keys}>
          <button
            type="button"
            className={clsx(css.trigger, !wide && css.rail)}
            aria-label={t('trigger')}
            aria-keyshortcuts={shortcut?.aria}
            aria-haspopup="dialog"
            aria-expanded={open}
            onClick={() => { actions.open() }}
          >
            {renderSlot('settings.trigger', { wide })}
          </button>
        </Tooltip> })}
        <ConnectionIndicator
          state={wide && desktopUpdate.presentation?.phase !== 'installing' ? connectionIndicator : undefined}
          disconnectedLabel={t('connection.error')}
          connectingLabel={t('connection.connecting')}
          recoveredLabel={t('connection.connected')}
          reconnectActionLabel={t('connection.reconnect')}
          restartActionLabel={t('connection.restart')}
          onReconnect={reconnect}
        />
        <DesktopUpdateIndicator wide={wide} hidden={connectionIndicator !== undefined && desktopUpdate.presentation?.phase !== 'installing'}
          t={t} view={desktopUpdate} onOpen={openDesktopUpdate} />
      </div>
      {open && (
        <Portal>
          <SettingsPanel
            rows={rows}
            renderSlot={renderSlot}
            renderFactorySlot={renderFactorySlot}
            t={t}
            activeId={activeId}
            onSelect={actions.select}
            onClose={close}
          />
        </Portal>
      )}
      {/* Dialog chrome and `#root` inert ownership live inside each step's
          visible branch. A step still deciding (private facts loading)
          renders null, so nothing paints or blocks while it decides. */}
      {onboardingStep !== undefined && renderSlot('settings.onboarding', {
        stepId: onboardingStep.id,
        explicit: requestedOnboarding !== undefined,
        complete: () => { completeOnboardingStep(onboardingStep.id) },
        openSection,
      }, { only: onboardingStep.id })}
    </>
  )
}
