/**
 * Header toolbar, teaching-style radiogroup, style-replay banner, runtime error banner,
 * and fullscreen lab toolbar for `ExplainWidgetCard`.
 */
import { memo, useLayoutEffect, useRef, useState } from 'react'
import type * as React from 'react'
import { createPortal } from 'react-dom'
import { IconEllipsisOutlineRegular, Menu, type MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ExplainRuntimeError } from './bridge.ts'
import {
  TEACHING_STYLE_OPTIONS,
  type ExplainTeachingStyle,
  type ExplainTranslate,
} from './explain-card-runtime.ts'
import css from './ExplainWidgetCard.module.css'
import type { ExplainReactionKind } from './frame.ts'

/** Props for {@link ExplainTeachingStyleSwitcher}. */
export interface ExplainTeachingStyleSwitcherProps {
  readonly t: ExplainTranslate
  readonly enabled: boolean
  readonly teachingStyle: ExplainTeachingStyle
  readonly teachingStyleBusy: boolean
  readonly onSelectStyle: (style: ExplainTeachingStyle) => void
  readonly onQueueStyleFocus: (group: HTMLElement, style: ExplainTeachingStyle) => void
}

/**
 * Accessible radiogroup switcher allowing users to change the companion teaching style from the explanation card.
 * @param props - Active style, busy flag, locale lookup, and style-change callbacks.
 * @returns Radiogroup element or `null` when style persistence is unavailable.
 */
export const ExplainTeachingStyleSwitcher = memo(function ExplainTeachingStyleSwitcher({
  t,
  enabled,
  teachingStyle,
  teachingStyleBusy,
  onSelectStyle,
  onQueueStyleFocus,
}: ExplainTeachingStyleSwitcherProps): React.JSX.Element | null {
  if (!enabled) return null

  const handleKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    currentIndex: number,
  ): void => {
    if (teachingStyleBusy) return
    const total = TEACHING_STYLE_OPTIONS.length
    let nextIndex: number | null = null
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIndex = (currentIndex + 1) % total
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIndex = (currentIndex - 1 + total) % total
    } else if (event.key === 'Home') {
      nextIndex = 0
    } else if (event.key === 'End') {
      nextIndex = total - 1
    }
    if (nextIndex === null) return
    const nextOption = TEACHING_STYLE_OPTIONS[nextIndex]
    if (nextOption === undefined) return
    event.preventDefault()
    const group = event.currentTarget.closest<HTMLElement>('[role="radiogroup"]')
    const targetButton = group?.querySelector<HTMLButtonElement>(
      `button[role="radio"][data-avenlo-explain-style="${nextOption.style}"]`,
    )
    if (nextOption.style !== teachingStyle && group !== null) {
      onQueueStyleFocus(group, nextOption.style)
    }
    targetButton?.focus()
    onSelectStyle(nextOption.style)
  }

  return (
    <div
      className={css.teachingStyleGroup}
      role="radiogroup"
      aria-label={t('teachingStyleGroup')}
      data-avenlo-explain-teaching-style=""
    >
      {TEACHING_STYLE_OPTIONS.map(({ style, key }, index) => (
        <button
          key={style}
          type="button"
          role="radio"
          className={css.teachingStyleBtn}
          aria-checked={teachingStyle === style}
          tabIndex={teachingStyle === style ? 0 : -1}
          disabled={teachingStyleBusy}
          data-avenlo-explain-style={style}
          onClick={() => { onSelectStyle(style) }}
          onKeyDown={(event) => { handleKeyDown(event, index) }}
        >
          {t(key)}
        </button>
      ))}
    </div>
  )
})

/** Props for {@link ExplainStyleReplayBanner}. */
export interface ExplainStyleReplayBannerProps {
  readonly t: ExplainTranslate
  readonly styleReplayOffer: ExplainTeachingStyle | null
  readonly onReplayWithStyle: (styleLabel: string) => void
  readonly onDismiss: () => void
}

/**
 * Post-switch banner offering to re-explain the current interactive step in the newly chosen teaching style.
 * @param props - Offered style, replay callback, and dismiss callback.
 * @returns Status banner element or `null`.
 */
export const ExplainStyleReplayBanner = memo(function ExplainStyleReplayBanner({
  t,
  styleReplayOffer,
  onReplayWithStyle,
  onDismiss,
}: ExplainStyleReplayBannerProps): React.JSX.Element | null {
  if (styleReplayOffer === null) return null
  const option = TEACHING_STYLE_OPTIONS.find(item => item.style === styleReplayOffer)
  if (option === undefined) return null
  const styleLabel = t(option.key)
  return (
    <div
      className={css.styleReplayBar}
      role="status"
      data-avenlo-explain-style-replay={styleReplayOffer}
    >
      <button
        type="button"
        className={css.styleReplayBtn}
        data-avenlo-explain-style-replay-action=""
        onClick={() => { onReplayWithStyle(styleLabel) }}
      >
        {t('styleReplayAction', { style: styleLabel })}
      </button>
      <button
        type="button"
        className={css.styleReplayDismissBtn}
        aria-label={t('styleReplayDismiss')}
        data-avenlo-explain-style-replay-dismiss=""
        onClick={onDismiss}
      >
        {t('styleReplayDismiss')}
      </button>
    </div>
  )
})

/** Props for {@link ExplainRuntimeErrorBanner}. */
export interface ExplainRuntimeErrorBannerProps {
  readonly t: ExplainTranslate
  readonly runtimeErrors: readonly ExplainRuntimeError[]
  readonly onRequestFix: () => void
  readonly onDismissErrors: () => void
}

/**
 * Inline alert banner surfacing captured sandboxed widget script errors with a one-click companion repair action.
 * @param props - Captured error list and repair/dismiss callbacks.
 * @returns Alert banner or `null` when no errors are recorded.
 */
export const ExplainRuntimeErrorBanner = memo(function ExplainRuntimeErrorBanner({
  t,
  runtimeErrors,
  onRequestFix,
  onDismissErrors,
}: ExplainRuntimeErrorBannerProps): React.JSX.Element | null {
  const firstRuntimeError = runtimeErrors[0]
  if (firstRuntimeError === undefined) return null
  const errorMessage = runtimeErrors.length > 1
    ? t('runtimeErrorBannerCount', {
      count: runtimeErrors.length,
      message: firstRuntimeError.message,
    })
    : t('runtimeErrorBanner', { message: firstRuntimeError.message })
  return (
    <div className={css.runtimeErrorBar} role="alert" data-avenlo-explain-error-banner="">
      <span className={css.runtimeErrorDetail} title={errorMessage}>
        {errorMessage}
      </span>
      <div className={css.runtimeErrorActions}>
        <button
          type="button"
          className={css.actionBtn}
          onClick={onRequestFix}
          data-avenlo-explain-fix=""
        >
          {t('fixWithCompanion')}
        </button>
        <button
          type="button"
          className={css.iconActionBtn}
          aria-label={t('dismissError')}
          onClick={onDismissErrors}
          data-avenlo-explain-error-dismiss=""
        >
          ×
        </button>
      </div>
    </div>
  )
})

interface ExplainDevOverflowMenuProps {
  readonly t: ExplainTranslate
  readonly devMenuOpen: boolean
  readonly onToggleDevMenu: () => void
  readonly onCloseDevMenu: () => void
  readonly devMenuItems: readonly MenuEntry[]
  readonly onSelectDevMenuItem: (id: string) => void
}

interface ExpandedStageMenuPortalState {
  readonly host: HTMLElement
  readonly x: number
  readonly y: number
  readonly align: 'start' | 'end'
}

function ExplainDevOverflowMenu({
  t,
  devMenuOpen,
  onToggleDevMenu,
  onCloseDevMenu,
  devMenuItems,
  onSelectDevMenuItem,
}: ExplainDevOverflowMenuProps): React.JSX.Element {
  return (
    <Menu
      open={devMenuOpen}
      onClose={onCloseDevMenu}
      align="end"
      portal
      compact
      items={devMenuItems}
      onSelect={onSelectDevMenuItem}
      anchor={(
        <button
          type="button"
          className={css.iconActionBtn}
          aria-label={t('moreActions')}
          aria-haspopup="menu"
          aria-expanded={devMenuOpen}
          onClick={onToggleDevMenu}
          data-avenlo-explain-more=""
        >
          <IconEllipsisOutlineRegular size={14} />
        </button>
      )}
    />
  )
}

function ExplainExpandedStageOverflowMenu({
  t,
  devMenuOpen,
  onToggleDevMenu,
  onCloseDevMenu,
  devMenuItems,
  onSelectDevMenuItem,
}: ExplainDevOverflowMenuProps): React.JSX.Element {
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const [portalState, setPortalState] = useState<ExpandedStageMenuPortalState | null>(null)

  useLayoutEffect(() => {
    if (!devMenuOpen) {
      setPortalState(null)
      return
    }
    const trigger = triggerRef.current
    if (trigger === null) return
    const host = trigger.closest<HTMLElement>('[data-avenlo-explain-stage="expanded"]') ?? document.body
    const updatePosition = (): void => {
      const rect = trigger.getBoundingClientRect()
      const hasLayoutBox = rect.width > 0 || rect.height > 0 || rect.right > 0 || rect.bottom > 0
      const align: 'start' | 'end' = hasLayoutBox && rect.right < 200 ? 'start' : 'end'
      const x = !hasLayoutBox
        ? 0
        : align === 'start'
          ? Math.max(12, rect.left)
          : Math.min(window.innerWidth - 12, rect.right)
      const y = hasLayoutBox ? Math.max(0, rect.bottom) : 0
      setPortalState({ host, x, y, align })
    }
    updatePosition()
    window.addEventListener('resize', updatePosition)
    return () => { window.removeEventListener('resize', updatePosition) }
  }, [devMenuOpen])

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={css.iconActionBtn}
        aria-label={t('moreActions')}
        aria-haspopup="menu"
        aria-expanded={devMenuOpen}
        onClick={onToggleDevMenu}
        data-avenlo-explain-more=""
      >
        <IconEllipsisOutlineRegular size={14} />
      </button>
      {devMenuOpen && portalState !== null && createPortal(
        <Menu
          open
          onClose={onCloseDevMenu}
          align={portalState.align}
          portal={false}
          compact
          items={devMenuItems}
          onSelect={onSelectDevMenuItem}
          anchor={null}
          anchorRef={triggerRef}
          anchorPoint={{ x: portalState.x, y: portalState.y }}
        />,
        portalState.host,
      )}
    </>
  )
}

/** Props for {@link ExplainCardHeader}. */
export interface ExplainCardHeaderProps {
  readonly t: ExplainTranslate
  readonly title: string
  readonly summary?: string | undefined
  readonly teachingStyleProps: ExplainTeachingStyleSwitcherProps
  readonly expandBtnRef: React.RefObject<HTMLButtonElement | null>
  readonly isLabExpanded: boolean
  readonly onOpenLab: () => void
  readonly onCloseLab: () => void
  readonly devMenuOpen: boolean
  readonly onToggleDevMenu: () => void
  readonly onCloseDevMenu: () => void
  readonly devMenuItems: readonly MenuEntry[]
  readonly onSelectDevMenuItem: (id: string) => void
}

/**
 * Card header displaying widget title/summary, teaching-style switcher, lab expand/collapse, and overflow menu (reset/export/source).
 * @param props - Header copy, control states, overflow menu entries, and action callbacks.
 * @returns Card header element.
 */
export const ExplainCardHeader = memo(function ExplainCardHeader({
  t,
  title,
  summary,
  teachingStyleProps,
  expandBtnRef,
  isLabExpanded,
  onOpenLab,
  onCloseLab,
  devMenuOpen,
  onToggleDevMenu,
  onCloseDevMenu,
  devMenuItems,
  onSelectDevMenuItem,
}: ExplainCardHeaderProps): React.JSX.Element {
  return (
    <div className={css.header}>
      <div className={css.titleGroup}>
        <span className={css.cardHeading}>{title}</span>
        {summary !== undefined && (
          <span className={css.cardCaption}>{summary}</span>
        )}
      </div>
      <div className={css.actions}>
        <ExplainTeachingStyleSwitcher {...teachingStyleProps} />
        <button
          ref={expandBtnRef}
          type="button"
          className={css.actionBtn}
          aria-expanded={isLabExpanded}
          onClick={isLabExpanded ? onCloseLab : onOpenLab}
          data-avenlo-explain-expand=""
        >
          {isLabExpanded ? t('collapseLab') : t('expandLab')}
        </button>
        <ExplainDevOverflowMenu
          t={t}
          devMenuOpen={!isLabExpanded && devMenuOpen}
          onToggleDevMenu={onToggleDevMenu}
          onCloseDevMenu={onCloseDevMenu}
          devMenuItems={devMenuItems}
          onSelectDevMenuItem={onSelectDevMenuItem}
        />
      </div>
    </div>
  )
})

/** Props for {@link ExplainLabToolbar}. */
export interface ExplainLabToolbarProps {
  readonly t: ExplainTranslate
  readonly title: string
  readonly summary?: string | undefined
  readonly teachingStyleProps: ExplainTeachingStyleSwitcherProps
  readonly recentReaction: ExplainReactionKind | null
  readonly companionPillLabel: string
  readonly hasRuntimeError: boolean
  readonly onToggleCompanionAsk: (triggerEl: HTMLButtonElement) => void
  readonly onRequestFix: () => void
  readonly onCloseLab: () => void
  readonly devMenuOpen: boolean
  readonly onToggleDevMenu: () => void
  readonly onCloseDevMenu: () => void
  readonly devMenuItems: readonly MenuEntry[]
  readonly onSelectDevMenuItem: (id: string) => void
}

/**
 * Top toolbar rendered inside the expanded fullscreen lab dialog.
 * @param props - Widget title/summary, companion pill state, repair action flag, and modal controls.
 * @returns Expanded lab toolbar element.
 */
export const ExplainLabToolbar = memo(function ExplainLabToolbar({
  t,
  title,
  summary,
  teachingStyleProps,
  recentReaction,
  companionPillLabel,
  hasRuntimeError,
  onToggleCompanionAsk,
  onRequestFix,
  onCloseLab,
  devMenuOpen,
  onToggleDevMenu,
  onCloseDevMenu,
  devMenuItems,
  onSelectDevMenuItem,
}: ExplainLabToolbarProps): React.JSX.Element {
  return (
    <div className={css.labToolbar}>
      <div className={css.titleGroup}>
        <span className={css.cardHeading}>{title}</span>
        {summary !== undefined && (
          <span className={css.cardCaption}>{summary}</span>
        )}
      </div>
      <div className={css.actions}>
        <ExplainTeachingStyleSwitcher {...teachingStyleProps} />
        <button
          type="button"
          className={css.companionPill}
          data-tone={recentReaction ?? 'idle'}
          data-avenlo-explain-companion-pill={recentReaction ?? 'idle'}
          onClick={(ev) => { onToggleCompanionAsk(ev.currentTarget) }}
        >
          {companionPillLabel}
        </button>
        {hasRuntimeError && (
          <button
            type="button"
            className={css.actionBtn}
            onClick={onRequestFix}
            data-avenlo-explain-fix=""
          >
            {t('fixWithCompanion')}
          </button>
        )}
        <button
          type="button"
          className={css.actionBtn}
          onClick={onCloseLab}
          data-avenlo-explain-collapse=""
        >
          {t('collapseLab')}
        </button>
        <ExplainExpandedStageOverflowMenu
          t={t}
          devMenuOpen={devMenuOpen}
          onToggleDevMenu={onToggleDevMenu}
          onCloseDevMenu={onCloseDevMenu}
          devMenuItems={devMenuItems}
          onSelectDevMenuItem={onSelectDevMenuItem}
        />
      </div>
    </div>
  )
})
