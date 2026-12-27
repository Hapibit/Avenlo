/**
 * Phase status cards, sandboxed iframe stage, exploration footer, inline quick-ask bar,
 * send confirmation region, and source pane for `ExplainWidgetCard`.
 */
import { memo, useCallback, useMemo, useState } from 'react'
import type * as React from 'react'
import { isImeComposing } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { Menu, type MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { sanitizeFollowUpPrompt } from './bridge.ts'
import {
  extractExplainErrorReason,
  type ExplainQuickBreakdownMode,
  type ExplainTeachingStyle,
  type ExplainTranslate,
} from './explain-card-runtime.ts'
import type { ExplainChatCallStage } from './explain-definition.ts'
import {
  ExplainLabToolbar,
  ExplainStyleReplayBanner,
  type ExplainTeachingStyleSwitcherProps,
} from './ExplainCardHeader.tsx'
import css from './ExplainWidgetCard.module.css'
import {
  EXPLAIN_FRAME_SANDBOX,
  readStreamedWidgetTitle,
  type ExplainReactionKind,
} from './frame.ts'
import type { ExplainUiKey } from './locales.ts'
import type { PartialExplainArgs } from './streaming-preview.ts'

/** Props for {@link ExplainPhaseStatusCard}. */
export interface ExplainPhaseStatusCardProps {
  readonly call: ExplainChatCallStage
  readonly partialArgs?: PartialExplainArgs | undefined
  readonly t: ExplainTranslate
}

function areExplainPhaseStatusPropsEqual(
  prev: ExplainPhaseStatusCardProps,
  next: ExplainPhaseStatusCardProps,
): boolean {
  if (prev.t !== next.t) return false
  if (prev.partialArgs?.action !== next.partialArgs?.action) return false
  if (prev.partialArgs?.title !== next.partialArgs?.title) return false
  if (prev.call === next.call) return true
  if (prev.call.phase !== next.call.phase || prev.call.callId !== next.call.callId) return false
  if (prev.call.phase === 'preparing') return true
  if (prev.call.phase === 'start' && next.call.phase === 'start') {
    const fallback = next.t('fallbackTitle')
    return readStreamedWidgetTitle(prev.call.argsRaw, fallback)
      === readStreamedWidgetTitle(next.call.argsRaw, fallback)
  }
  return false
}

/**
 * Fallback status card for `preparing`, streaming `start`, and error/malformed `result` tool phases.
 * @param props - Normalized call stage, optional streamed partial args, and localized translator.
 * @returns Status or alert card element.
 */
export const ExplainPhaseStatusCard = memo(function ExplainPhaseStatusCard({
  call,
  partialArgs,
  t,
}: ExplainPhaseStatusCardProps): React.JSX.Element {
  if (call.phase === 'preparing') {
    if (partialArgs?.action === 'update') {
      const statusText = partialArgs.title !== undefined && partialArgs.title.length > 0
        ? t('updatingStatus', { name: partialArgs.title })
        : t('updatingStatusGeneric')
      return (
        <div className={css.card} data-avenlo-explain-card="preparing">
          <div className={css.statusRow} role="status">{statusText}</div>
        </div>
      )
    }
    return (
      <div className={css.card} data-avenlo-explain-card="preparing">
        <div className={css.statusRow} role="status">{t('preparingStatus')}</div>
      </div>
    )
  }
  if (call.phase === 'start') {
    const runningName = partialArgs?.title ?? readStreamedWidgetTitle(call.argsRaw, t('fallbackTitle'))
    const statusText = partialArgs?.action === 'update'
      ? (partialArgs.title !== undefined && partialArgs.title.length > 0
        ? t('updatingStatus', { name: partialArgs.title })
        : t('updatingStatusGeneric'))
      : t('runningStatus', { name: runningName })
    return (
      <div className={css.card} data-avenlo-explain-card="running">
        <div className={css.statusRow} role="status">{statusText}</div>
      </div>
    )
  }
  const reason = extractExplainErrorReason(call, t('unknownFailure'))
  return (
    <div className={css.card} data-avenlo-explain-card="error">
      <div className={css.errorRow} role="alert">{t('errorStatus', { reason })}</div>
    </div>
  )
}, areExplainPhaseStatusPropsEqual)

/** Props for {@link ExplainInlineAskBar}. */
export interface ExplainInlineAskBarProps {
  readonly t: ExplainTranslate
  readonly inlineAskInputRef: React.RefObject<HTMLInputElement | null>
  readonly inlineAskText: string
  readonly inlineAskBusy: boolean
  readonly inlineAskError: string | null
  readonly onApplyQuickBreakdown: (mode: ExplainQuickBreakdownMode) => void
  readonly onTextChange: (value: string) => void
  readonly onSend: () => void
  readonly onPutDraft: () => void
  readonly onClose: () => void
}

/**
 * Inline quick-ask bar with one-click breakdown chips (`counterexample`, `trace`, `analogy`) and IME-aware keyboard controls.
 * @param props - Input ref, draft text, busy/error state, and action callbacks.
 * @returns Inline quick-ask `<section>` element.
 */
export const ExplainInlineAskBar = memo(function ExplainInlineAskBar({
  t,
  inlineAskInputRef,
  inlineAskText,
  inlineAskBusy,
  inlineAskError,
  onApplyQuickBreakdown,
  onTextChange,
  onSend,
  onPutDraft,
  onClose,
}: ExplainInlineAskBarProps): React.JSX.Element {
  const sendDisabled = inlineAskBusy || sanitizeFollowUpPrompt(inlineAskText) === null
  return (
    <section
      className={css.inlineAskBar}
      aria-label={t('inlineAskLabel')}
      data-avenlo-explain-inline-ask=""
    >
      <div className={css.quickBreakRow} data-avenlo-explain-quick-breaks="">
        <button
          type="button"
          className={css.quickBreakChip}
          disabled={inlineAskBusy}
          data-avenlo-explain-break="counterexample"
          onClick={() => { onApplyQuickBreakdown('counterexample') }}
        >
          {t('quickBreakCounterexample')}
        </button>
        <button
          type="button"
          className={css.quickBreakChip}
          disabled={inlineAskBusy}
          data-avenlo-explain-break="trace"
          onClick={() => { onApplyQuickBreakdown('trace') }}
        >
          {t('quickBreakTrace')}
        </button>
        <button
          type="button"
          className={css.quickBreakChip}
          disabled={inlineAskBusy}
          data-avenlo-explain-break="analogy"
          onClick={() => { onApplyQuickBreakdown('analogy') }}
        >
          {t('quickBreakAnalogy')}
        </button>
      </div>
      <div className={css.inlineAskRow}>
        <input
          ref={inlineAskInputRef}
          type="text"
          className={css.inlineAskInput}
          value={inlineAskText}
          aria-label={t('inlineAskLabel')}
          placeholder={t('inlineAskPlaceholder')}
          disabled={inlineAskBusy}
          onChange={(ev) => { onTextChange(ev.target.value) }}
          onKeyDown={(ev) => {
            if (isImeComposing(ev)) return
            if (ev.key === 'Escape') {
              ev.preventDefault()
              ev.stopPropagation()
              onClose()
              return
            }
            if (ev.key === 'Enter' && !ev.shiftKey) {
              ev.preventDefault()
              onSend()
            }
          }}
        />
        <button
          type="button"
          className={`${css.confirmBtn} ${css.confirmBtnPrimary}`}
          disabled={sendDisabled}
          onClick={onSend}
        >
          {inlineAskBusy ? t('sendingStatus') : t('confirmSend')}
        </button>
        <button
          type="button"
          className={css.confirmBtn}
          disabled={sendDisabled}
          onClick={onPutDraft}
        >
          {t('fillDraftInstead')}
        </button>
        <button
          type="button"
          className={css.confirmBtn}
          disabled={inlineAskBusy}
          onClick={onClose}
        >
          {t('inlineAskClose')}
        </button>
      </div>
      {inlineAskError !== null && (
        <div className={css.confirmError} role="alert">{inlineAskError}</div>
      )}
    </section>
  )
})

/** Props for {@link ExplainConfirmRegion}. */
export interface ExplainConfirmRegionProps {
  readonly t: ExplainTranslate
  readonly pendingSend: string | null
  readonly sendBusy: boolean
  readonly sendError: string | null
  readonly onConfirmSend: () => void
  readonly onFillDraftInstead: () => void
  readonly onCancelSend: () => void
}

/**
 * Confirmation bar gating widget-initiated follow-up prompt submission with preview, draft-fill, and cancel actions.
 * @param props - Pending prompt text, busy/error state, and confirmation handlers.
 * @returns Confirmation `<section>` or `null` when idle.
 */
export const ExplainConfirmRegion = memo(function ExplainConfirmRegion({
  t,
  pendingSend,
  sendBusy,
  sendError,
  onConfirmSend,
  onFillDraftInstead,
  onCancelSend,
}: ExplainConfirmRegionProps): React.JSX.Element | null {
  if (pendingSend === null) return null
  return (
    <section className={css.confirmBar} aria-label={t('sendConfirmTitle')} data-avenlo-explain-confirm="">
      <div className={css.confirmHeader}>
        <span className={css.confirmTitle}>{t('sendConfirmTitle')}</span>
        <div className={css.confirmActions}>
          <button
            type="button"
            className={`${css.confirmBtn} ${css.confirmBtnPrimary}`}
            disabled={sendBusy}
            onClick={onConfirmSend}
          >
            {sendBusy ? t('sendingStatus') : t('confirmSend')}
          </button>
          <button
            type="button"
            className={css.confirmBtn}
            disabled={sendBusy}
            onClick={onFillDraftInstead}
          >
            {t('fillDraftInstead')}
          </button>
          <button
            type="button"
            className={css.confirmBtn}
            disabled={sendBusy}
            onClick={onCancelSend}
          >
            {t('cancelSend')}
          </button>
        </div>
      </div>
      <div className={css.confirmPreview} title={pendingSend}>{pendingSend}</div>
      {sendError !== null && (
        <div className={css.confirmError} role="alert">{sendError}</div>
      )}
    </section>
  )
})

/** Props for {@link ExplainExploreBar}. */
export interface ExplainExploreBarProps {
  readonly expanded?: boolean
  readonly t: ExplainTranslate
  readonly recentReaction: ExplainReactionKind | null
  readonly liveState: string
  readonly footerReceipt: ExplainUiKey | null
  readonly onActionAha: () => void
  readonly onActionConfused: (triggerEl: HTMLButtonElement) => void
  readonly onActionAskState: (triggerEl: HTMLButtonElement) => void
  readonly onActionDistillGraph: () => void
  readonly onActionBoundaryVariant: () => void
  readonly onActionRememberBreakthrough: () => void
}

/**
 * Zero-quiz exploration footer surfacing reaction chips, live state summary, transient receipts, and post-aha next steps.
 * @param props - Reaction/state/receipt values and footer action callbacks.
 * @returns Exploration footer `<section>` element.
 */
export const ExplainExploreBar = memo(function ExplainExploreBar({
  expanded = false,
  t,
  recentReaction,
  liveState,
  footerReceipt,
  onActionAha,
  onActionConfused,
  onActionAskState,
  onActionDistillGraph,
  onActionBoundaryVariant,
  onActionRememberBreakthrough,
}: ExplainExploreBarProps): React.JSX.Element {
  const [moreOpen, setMoreOpen] = useState(false)
  const handleCloseMore = useCallback((): void => { setMoreOpen(false) }, [])
  const handleToggleMore = useCallback((): void => { setMoreOpen(value => !value) }, [])
  const handleSelectMore = useCallback((id: string): void => {
    setMoreOpen(false)
    if (id === 'graph') onActionDistillGraph()
  }, [onActionDistillGraph])
  const moreItems = useMemo(() => [{ id: 'graph', label: t('actionDistillGraph') }], [t])
  const singleMoreItem = moreItems.length === 1 ? moreItems[0] : undefined
  return (
    <section className={css.exploreBar} aria-label={t('exploreBarLabel')} data-avenlo-explain-footer="">
      <div className={css.exploreActions}>
        <button
          type="button"
          className={css.exploreChip}
          data-avenlo-explain-action="aha"
          data-active={recentReaction === 'aha' ? 'true' : undefined}
          onClick={onActionAha}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
            <path d="M9 18h6" />
            <path d="M10 22h4" />
            <path d="M15.09 14c.18-.98.65-1.74 1.41-2.5A4.65 4.65 0 0 0 18 8 6 6 0 0 0 6 8c0 1 .23 2.23 1.5 3.5A4.61 4.61 0 0 1 8.91 14" />
          </svg>
          {t('actionAha')}
        </button>
        <button
          type="button"
          className={css.exploreChip}
          data-avenlo-explain-action="confused"
          data-active={recentReaction === 'confused' ? 'true' : undefined}
          onClick={(ev) => { onActionConfused(ev.currentTarget) }}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
            <circle cx="12" cy="12" r="10" />
            <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
            <path d="M12 17h.01" />
          </svg>
          {t('actionConfused')}
        </button>
        <button
          type="button"
          className={css.exploreChip}
          data-avenlo-explain-action="ask"
          onClick={(ev) => { onActionAskState(ev.currentTarget) }}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
            <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
          </svg>
          {t('actionAskState')}
        </button>
        {singleMoreItem !== undefined ? (
          <button
            type="button"
            className={css.exploreChip}
            data-avenlo-explain-action={singleMoreItem.id}
            onClick={() => { handleSelectMore(singleMoreItem.id) }}
          >
            {singleMoreItem.label}
          </button>
        ) : moreItems.length > 1 ? (
          <Menu
            open={moreOpen}
            onClose={handleCloseMore}
            autoFocus
            compact
            align="end"
            side="top"
            portal={!expanded}
            selection="fill"
            items={moreItems}
            onSelect={handleSelectMore}
            anchor={(
              <button
                type="button"
                className={css.exploreChip}
                data-avenlo-explain-action="more"
                aria-haspopup="menu"
                aria-expanded={moreOpen}
                onClick={handleToggleMore}
              >
                {t('exploreMore')}
              </button>
            )}
          />
        ) : null}
      </div>
      {(liveState.length > 0 || footerReceipt !== null) && (
        <div className={css.exploreMeta}>
          {liveState.length > 0 && (
            <span className={css.liveStateChip} title={liveState} data-avenlo-explain-live-state="">
              {t('liveStateBadge', { state: liveState })}
            </span>
          )}
          {footerReceipt !== null && (
            <span className={css.receiptNote} role="status" data-avenlo-explain-receipt="">
              {t(footerReceipt)}
            </span>
          )}
          {footerReceipt === 'receiptAha' && (
            <span className={css.ahaNextActions} data-avenlo-explain-aha-next="">
              <button
                type="button"
                className={css.ahaNextBtn}
                data-avenlo-explain-aha-action="boundary"
                onClick={onActionBoundaryVariant}
              >
                {t('ahaNextBoundaryVariant')}
              </button>
              <button
                type="button"
                className={css.ahaNextBtn}
                data-avenlo-explain-aha-action="remember"
                onClick={onActionRememberBreakthrough}
              >
                {t('ahaNextRememberBreakthrough')}
              </button>
            </span>
          )}
        </div>
      )}
    </section>
  )
})

/** Props for {@link ExplainCardStage}. */
export interface ExplainCardStageProps {
  readonly t: ExplainTranslate
  readonly title: string
  readonly summary?: string | undefined
  readonly effectiveHeight: number
  readonly isMounted: boolean
  readonly isSlept: boolean
  readonly isLabExpanded: boolean
  readonly inViewport: boolean
  readonly overflowClipped: boolean
  readonly stageThemeVars?: React.CSSProperties | undefined
  readonly stagePopoverRef: React.RefObject<HTMLDivElement | null>
  readonly labDialogRef: React.RefObject<HTMLDivElement | null>
  readonly iframeRef: React.RefObject<HTMLIFrameElement | null>
  readonly frameToken: string
  readonly srcDoc: string
  readonly colorScheme: 'light' | 'dark'
  readonly onFrameLoad: () => void
  readonly onResumeSlept: () => void
  readonly onOpenLab: () => void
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
  readonly styleReplayOffer: ExplainTeachingStyle | null
  readonly onReplayWithStyle: (styleLabel: string) => void
  readonly onDismissStyleReplay: () => void
  readonly exploreBarProps: ExplainExploreBarProps
  readonly inlineAskOpen: boolean
  readonly inlineAskBarProps: ExplainInlineAskBarProps
  readonly confirmRegionProps: ExplainConfirmRegionProps
}

/**
 * Sandboxed iframe stage supporting lossless single-iframe fullscreen expansion, LRU sleep placeholders, and overflow affordance.
 * @param props - Stage layout/theme state, iframe refs/document, and fullscreen toolbar/footer props.
 * @returns Stage slot wrapper element.
 */
export const ExplainCardStage = memo(function ExplainCardStage({
  t,
  title,
  summary,
  effectiveHeight,
  isMounted,
  isSlept,
  isLabExpanded,
  inViewport,
  overflowClipped,
  stageThemeVars,
  stagePopoverRef,
  labDialogRef,
  iframeRef,
  frameToken,
  srcDoc,
  colorScheme,
  onFrameLoad,
  onResumeSlept,
  onOpenLab,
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
  styleReplayOffer,
  onReplayWithStyle,
  onDismissStyleReplay,
  exploreBarProps,
  inlineAskOpen,
  inlineAskBarProps,
  confirmRegionProps,
}: ExplainCardStageProps): React.JSX.Element {
  return (
    <div
      className={css.stageSlot}
      style={{ height: `${String(effectiveHeight)}px` }}
    >
      {isMounted ? (
        <div
          ref={stagePopoverRef}
          className={isLabExpanded ? `${css.labStage} ${css.labStageExpanded}` : css.labStage}
          style={stageThemeVars}
          data-avenlo-explain-stage={isLabExpanded ? 'expanded' : 'inline'}
        >
          <div
            ref={labDialogRef}
            className={isLabExpanded ? `${css.labDialog} ${css.labDialogExpanded}` : css.labDialog}
          >
            {isLabExpanded && (
              <ExplainLabToolbar
                t={t}
                title={title}
                summary={summary}
                teachingStyleProps={teachingStyleProps}
                recentReaction={recentReaction}
                companionPillLabel={companionPillLabel}
                hasRuntimeError={hasRuntimeError}
                onToggleCompanionAsk={onToggleCompanionAsk}
                onRequestFix={onRequestFix}
                onCloseLab={onCloseLab}
                devMenuOpen={devMenuOpen}
                onToggleDevMenu={onToggleDevMenu}
                onCloseDevMenu={onCloseDevMenu}
                devMenuItems={devMenuItems}
                onSelectDevMenuItem={onSelectDevMenuItem}
              />
            )}
            {isLabExpanded && (
              <ExplainStyleReplayBanner
                t={t}
                styleReplayOffer={styleReplayOffer}
                onReplayWithStyle={onReplayWithStyle}
                onDismiss={onDismissStyleReplay}
              />
            )}
            <iframe
              key={frameToken}
              ref={iframeRef}
              className={
                isLabExpanded
                  ? `${css.frame} ${css.frameExpanded}`
                  : !inViewport
                    ? `${css.frame} ${css.frameOffscreen}`
                    : css.frame
              }
              sandbox={EXPLAIN_FRAME_SANDBOX}
              srcDoc={srcDoc}
              onLoad={onFrameLoad}
              style={{
                height: isLabExpanded ? undefined : `${String(effectiveHeight)}px`,
                colorScheme,
              }}
              title={t('iframeLabel', { name: title })}
              aria-label={t('iframeLabel', { name: title })}
            />
            {isLabExpanded && (
              <>
                <ExplainExploreBar {...exploreBarProps} expanded />
                {inlineAskOpen && <ExplainInlineAskBar {...inlineAskBarProps} />}
                <ExplainConfirmRegion {...confirmRegionProps} />
              </>
            )}
          </div>
        </div>
      ) : isSlept ? (
        <div
          className={css.sleepPlaceholder}
          style={{ height: `${String(effectiveHeight)}px` }}
          data-avenlo-explain-slept=""
        >
          <button
            type="button"
            className={css.sleepResumeBtn}
            onClick={onResumeSlept}
          >
            {t('sleptResume')}
          </button>
        </div>
      ) : (
        <div
          className={css.frame}
          style={{ height: `${String(effectiveHeight)}px` }}
          data-avenlo-explain-placeholder=""
          aria-hidden="true"
        />
      )}
      {!isLabExpanded && overflowClipped && isMounted && (
        <div className={css.overflowFade}>
          <button
            type="button"
            className={css.overflowExpandBtn}
            onClick={onOpenLab}
            data-avenlo-explain-overflow-expand=""
          >
            {t('expandForFullContent')}
          </button>
        </div>
      )}
    </div>
  )
})

/** Props for {@link ExplainSourcePane}. */
export interface ExplainSourcePaneProps {
  readonly t: ExplainTranslate
  readonly html: string
}

/**
 * Collapsible code viewer displaying the settled explanation widget HTML source.
 * @param props - Locale lookup and raw HTML string.
 * @returns Source region `<section>` element.
 */
export const ExplainSourcePane = memo(function ExplainSourcePane({ t, html }: ExplainSourcePaneProps): React.JSX.Element {
  return (
    <section aria-label={t('sourceRegionLabel')}>
      <pre className={css.sourcePane}>
        <code>{html}</code>
      </pre>
    </section>
  )
})
