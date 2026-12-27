import type React from 'react'
import { useCallback, useId, useMemo, useRef, useState } from 'react'
import { Button, Checkbox, SegmentedControl } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { useAvenloVirtualizer } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { HomeCard } from '../HomeCard.tsx'
import lifeCss from '../LifestylePanels.module.css'
import type { QqLocale, QqTranslator } from './locales.ts'
import {
  createQqSurfTranslator,
  formatSurfDuration,
  formatSurfTimestamps,
  formatSurfWatchTime,
  type QqSurfPlatformFilter,
} from './locales/surf.ts'
import type {
  QqCompanionUiOverview,
  QqCompanionUiRemote,
  QqPeerProfile,
  QqSurfItem,
} from './qq-contract.ts'
import { resolveSurfControlsView, toSafeHttpsUrl } from './qq-pane-helpers.ts'
import { normalizeSurfFrameCount, SURF_FRAME_COUNT_OPTIONS } from './qq-ui-controller.ts'
import qqCss from './QqCompanionPane.module.css'
import ledgerCss from './QqLedgerPanel.module.css'
import { BiliLoginSection } from './QqLoginCard.tsx'
import { QqMemoriesCard } from './QqMemoriesCard.tsx'
import type { QqLoginSession } from './use-qq-login.ts'

const PLATFORM_FILTERS: readonly QqSurfPlatformFilter[] = ['all', 'bilibili', 'douyin']
const LEDGER_VIRTUAL_THRESHOLD = 30
const SURF_ROW_ESTIMATE_PX = 72
const PEER_ROW_ESTIMATE_PX = 68
const LEDGER_VIEWPORT_HEIGHT_PX = 480

interface VirtualPosition {
  readonly index: number
  readonly start: number
}

function SelectChevron(): React.JSX.Element {
  return (
    <svg
      className={ledgerCss.selectChevron}
      width={12}
      height={12}
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3 4.5 6 7.5 9 4.5" />
    </svg>
  )
}

/** Props accepted by `QqLedgerPanel`. */
export interface QqLedgerPanelProps {
  readonly panelId: string
  readonly tabId: string
  readonly remote?: QqCompanionUiRemote | undefined
  readonly locale: QqLocale
  readonly t: QqTranslator
  readonly loginSession: QqLoginSession
  readonly overview: QqCompanionUiOverview | null
  readonly surfItems: readonly QqSurfItem[]
  readonly peerProfiles: readonly QqPeerProfile[]
  readonly surfPillMeta: { readonly tone: 'neutral' | 'info' | 'warning' | 'success'; readonly label: string }
  readonly surfSkipReason: string | null
  readonly savingSurf: boolean
  readonly triggeringPlatform: 'auto' | 'bilibili' | 'douyin' | null
  readonly biliTriggerDisabled: boolean
  readonly biliTriggerTitle: string | undefined
  readonly douyinTriggerDisabled: boolean
  readonly douyinTriggerTitle: string | undefined
  readonly busyScopeKeys: ReadonlySet<string>
  readonly refreshingLedger?: boolean | undefined
  readonly onRefreshLedger?: (() => void) | undefined
  readonly onToggleSurfEnabled: (next: boolean) => void
  readonly onChangeSurfFrameCount: (nextCount: number) => void
  readonly onTriggerSurfNow: (platform: 'bilibili' | 'douyin') => void
  readonly onClearSocialScope: (scopeKey: string) => void
}

/**
 * Render the QQ Activity & Friends subtab containing transparent Bilibili/Douyin video-watching controls,
 * watched-video ledger with platform filter and frame telemetry, and isolated social peer scopes.
 * @param props - Panel identity, Remote bridge, surf controls/state, isolated peers, and action callbacks.
 * @returns Activity and isolated social ledger tabpanel element.
 */
export function QqLedgerPanel(props: QqLedgerPanelProps): React.JSX.Element {
  const {
    panelId,
    tabId,
    remote,
    locale,
    t,
    loginSession,
    overview,
    surfItems,
    peerProfiles,
    surfPillMeta,
    surfSkipReason,
    savingSurf,
    triggeringPlatform,
    biliTriggerDisabled,
    biliTriggerTitle,
    douyinTriggerDisabled,
    douyinTriggerTitle,
    busyScopeKeys,
    refreshingLedger = false,
    onRefreshLedger,
    onToggleSurfEnabled,
    onChangeSurfFrameCount,
    onTriggerSurfNow,
    onClearSocialScope,
  } = props

  const surfT = useMemo(() => createQqSurfTranslator(locale), [locale])
  const frameSelectId = useId()
  const filterControlId = useId()
  const [showAllActivity, setShowAllActivity] = useState(false)
  const [platformFilter, setPlatformFilter] = useState<QqSurfPlatformFilter>('all')
  const surfScrollRef = useRef<HTMLDivElement | null>(null)
  const peerScrollRef = useRef<HTMLDivElement | null>(null)

  const surfStatus = overview?.surfStatus
  const douyinCooldownLabel = resolveSurfControlsView({
    surfStatus,
    silentLatchActive: overview?.silentLatchActive === true,
    triggering: triggeringPlatform !== null,
    saving: savingSurf,
    locale,
    t,
  }).douyinCooldownLabel
  const surfEnabled = overview?.surfConfig.enabled ?? false
  const selectedFrameCount = normalizeSurfFrameCount(overview?.surfConfig.frameCount)
  const frameCountOptions = SURF_FRAME_COUNT_OPTIONS.includes(selectedFrameCount)
    ? SURF_FRAME_COUNT_OPTIONS
    : [...SURF_FRAME_COUNT_OPTIONS, selectedFrameCount].sort((a, b) => a - b)

  const { biliCount, douyinCount } = useMemo(() => {
    let bili = 0
    let douyin = 0
    for (const item of surfItems) {
      if (item.platform === 'bilibili') bili += 1
      else douyin += 1
    }
    return { biliCount: bili, douyinCount: douyin }
  }, [surfItems])
  const filterCounts = useMemo<Readonly<Record<QqSurfPlatformFilter, number>>>(() => ({
    all: surfItems.length,
    bilibili: biliCount,
    douyin: douyinCount,
  }), [biliCount, douyinCount, surfItems.length])
  const visibleSurfItems = useMemo(
    () => (platformFilter === 'all' ? surfItems : surfItems.filter(item => item.platform === platformFilter)),
    [platformFilter, surfItems],
  )

  const biliBusy = triggeringPlatform === 'bilibili' || (triggeringPlatform === null && surfStatus?.running === true)
  const douyinBusy = triggeringPlatform === 'douyin'

  const handleTriggerBili = useCallback(() => { onTriggerSurfNow('bilibili') }, [onTriggerSurfNow])
  const handleTriggerDouyin = useCallback(() => { onTriggerSurfNow('douyin') }, [onTriggerSurfNow])
  const handlePlatformFilterChange = useCallback((next: QqSurfPlatformFilter) => {
    setPlatformFilter(next)
    setShowAllActivity(false)
  }, [])
  const handleToggleShowAllActivity = useCallback(() => { setShowAllActivity(prev => !prev) }, [])
  const handleClearScopeClick = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const scopeKey = event.currentTarget.dataset.scopeKey
    if (scopeKey !== undefined) onClearSocialScope(scopeKey)
  }, [onClearSocialScope])

  const getSurfScrollElement = useCallback(() => surfScrollRef.current, [])
  const estimateSurfSize = useCallback(() => SURF_ROW_ESTIMATE_PX, [])
  const surfVirtualizer = useAvenloVirtualizer({
    count: showAllActivity ? visibleSurfItems.length : 0,
    getScrollElement: getSurfScrollElement,
    estimateSize: estimateSurfSize,
    threshold: LEDGER_VIRTUAL_THRESHOLD,
    overscan: 6,
    initialViewportHeight: LEDGER_VIEWPORT_HEIGHT_PX,
  })
  const rawMeasureSurfRow = surfVirtualizer.measureElement
  const measureSurfRow = useCallback((node: Element | null): void => {
    if (node !== null && node.getBoundingClientRect().height <= 0) return
    rawMeasureSurfRow(node)
  }, [rawMeasureSurfRow])

  const getPeerScrollElement = useCallback(() => peerScrollRef.current, [])
  const estimatePeerSize = useCallback(() => PEER_ROW_ESTIMATE_PX, [])
  const peerVirtualizer = useAvenloVirtualizer({
    count: peerProfiles.length,
    getScrollElement: getPeerScrollElement,
    estimateSize: estimatePeerSize,
    threshold: LEDGER_VIRTUAL_THRESHOLD,
    overscan: 6,
    initialViewportHeight: LEDGER_VIEWPORT_HEIGHT_PX,
  })
  const rawMeasurePeerRow = peerVirtualizer.measureElement
  const measurePeerRow = useCallback((node: Element | null): void => {
    if (node !== null && node.getBoundingClientRect().height <= 0) return
    rawMeasurePeerRow(node)
  }, [rawMeasurePeerRow])

  const renderSurfRow = (
    item: QqSurfItem,
    virtualRow?: VirtualPosition,
  ): React.JSX.Element => {
    const safeUrl = toSafeHttpsUrl(item.url)
    const author = item.author?.trim() ?? ''
    const watchTime = formatSurfWatchTime(item.createdAtMs)
    const durationSec = typeof item.durationSec === 'number'
      && Number.isFinite(item.durationSec)
      && item.durationSec > 0
      ? item.durationSec
      : null
    const effectiveFrames = item.framesSampled ?? item.frameTimestampsSec?.length
    const sampledTimestamps = formatSurfTimestamps(item.frameTimestampsSec)
    const moodText = item.moodTag.trim()
    const rowClassName = virtualRow !== undefined
      ? `${ledgerCss.surfRow ?? ''} ${ledgerCss.surfVirtualRow ?? ''}`
      : ledgerCss.surfRow
    let dataLast: 'true' | 'false' | undefined
    if (virtualRow !== undefined) {
      dataLast = virtualRow.index === visibleSurfItems.length - 1 ? 'true' : 'false'
    }
    return (
      <li
        key={item.id}
        className={rowClassName}
        data-index={virtualRow?.index}
        data-last={dataLast}
        ref={virtualRow !== undefined ? measureSurfRow : undefined}
        style={virtualRow !== undefined ? { transform: `translateY(${String(virtualRow.start)}px)` } : undefined}
      >
        <div className={ledgerCss.surfRowHeader}>
          <div className={ledgerCss.surfRowTitleWrap}>
            <span className={ledgerCss.surfPlatformInk} data-platform={item.platform}>
              {surfT.platformLabel(item.platform)}
            </span>
            <span className={qqCss.itemTitle}>{item.title}</span>
          </div>
          {safeUrl !== null && (
            <a
              href={safeUrl}
              target="_blank"
              rel="noopener noreferrer"
              className={ledgerCss.surfExternalLink}
            >
              {surfT.openOriginalLink}
            </a>
          )}
        </div>

        <div className={ledgerCss.surfDotMeta}>
          {author && <span>{surfT.authorLabel(item.platform, author)}</span>}
          {watchTime && <span>{watchTime}</span>}
          {durationSec !== null && <span>{formatSurfDuration(durationSec)}</span>}
          <span>{surfT.watchModeLabel(item.watchMode, effectiveFrames)}</span>
          {moodText && <span>{surfT.moodLabel(moodText)}</span>}
          {item.sharedToOwner === true && (
            <span className={ledgerCss.surfSharedInk}>{surfT.sharedToOwnerLabel}</span>
          )}
        </div>

        {sampledTimestamps && (
          <p className={ledgerCss.surfTimestampsLine}>
            {surfT.sampledFramesLine(sampledTimestamps)}
          </p>
        )}

        <p className={ledgerCss.surfSummary}>{item.summary}</p>
      </li>
    )
  }

  const renderPeerRow = (
    peer: QqPeerProfile,
    virtualRow?: VirtualPosition,
  ): React.JSX.Element => {
    const scopeBusy = busyScopeKeys.has(peer.scopeKey)
    const rowClassName = virtualRow !== undefined
      ? `${qqCss.itemRow ?? ''} ${ledgerCss.peerVirtualRow ?? ''}`
      : qqCss.itemRow
    let dataLast: 'true' | 'false' | undefined
    if (virtualRow !== undefined) {
      dataLast = virtualRow.index === peerProfiles.length - 1 ? 'true' : 'false'
    }
    return (
      <div
        key={peer.scopeKey}
        className={rowClassName}
        data-index={virtualRow?.index}
        data-last={dataLast}
        ref={virtualRow !== undefined ? measurePeerRow : undefined}
        style={virtualRow !== undefined ? { transform: `translateY(${String(virtualRow.start)}px)` } : undefined}
      >
        <div className={qqCss.itemBody}>
          <span className={qqCss.itemTitle}>{t.peerHeader(peer.displayName, peer.maskedPeerId)}</span>
          <span className={lifeCss.note}>{t.peerMeta(peer.scopeType, peer.interactionCount, peer.summaryNote)}</span>
        </div>
        <Button
          size="sm"
          variant="outline"
          disabled={scopeBusy}
          data-scope-key={peer.scopeKey}
          onClick={handleClearScopeClick}
        >
          {t.clearScopeButton}
        </Button>
      </div>
    )
  }

  let surfListBody: React.JSX.Element
  if (visibleSurfItems.length === 0) {
    surfListBody = (
      <div className={qqCss.cardList}>
        <p className={lifeCss.note}>
          {surfItems.length === 0 ? t.emptySurfNote : surfT.emptyFilteredNote(platformFilter)}
        </p>
      </div>
    )
  } else if (surfVirtualizer.enabled) {
    surfListBody = (
      <div ref={surfScrollRef} className={ledgerCss.surfScroll}>
        <ul
          className={ledgerCss.surfVirtualList}
          aria-label={surfT.listAria}
          style={{ height: surfVirtualizer.totalSize }}
        >
          {surfVirtualizer.virtualItems.map((virtualRow) => {
            const item = visibleSurfItems[virtualRow.index]
            if (!item) return null
            return renderSurfRow(item, virtualRow)
          })}
        </ul>
      </div>
    )
  } else {
    const displayedSurfItems = showAllActivity ? visibleSurfItems : visibleSurfItems.slice(0, 3)
    surfListBody = (
      <ul className={ledgerCss.surfList} aria-label={surfT.listAria}>
        {displayedSurfItems.map(item => renderSurfRow(item))}
      </ul>
    )
  }

  let peersBody: React.JSX.Element
  if (peerProfiles.length === 0) {
    peersBody = (
      <div className={qqCss.cardList}>
        <p className={lifeCss.note}>{t.emptyPeersNote}</p>
      </div>
    )
  } else if (peerVirtualizer.enabled) {
    peersBody = (
      <div ref={peerScrollRef} className={ledgerCss.peerScroll}>
        <div className={ledgerCss.peerVirtualList} style={{ height: peerVirtualizer.totalSize }}>
          {peerVirtualizer.virtualItems.map((virtualRow) => {
            const peer = peerProfiles[virtualRow.index]
            if (!peer) return null
            return renderPeerRow(peer, virtualRow)
          })}
        </div>
      </div>
    )
  } else {
    peersBody = (
      <div className={qqCss.cardList}>
        {peerProfiles.map(peer => renderPeerRow(peer))}
      </div>
    )
  }

  return (
    <div id={panelId} role="tabpanel" aria-labelledby={tabId} className={lifeCss.stack}>
      <HomeCard
        title={t.surfCardTitle}
        extra={(
          <span className={qqCss.statusReadout} data-tone="info">
            {t.surfLockedTag}
          </span>
        )}
      >
        {remote && <BiliLoginSection session={loginSession} locale={locale} t={t} />}
        <div className={qqCss.sectionDivider}>
          <div className={ledgerCss.surfControlsBar}>
            <Checkbox
              label={surfT.enableWatchCheck}
              checked={surfEnabled}
              disabled={!remote || savingSurf}
              onChange={onToggleSurfEnabled}
            />
            <div className={ledgerCss.surfSelectField}>
              <label htmlFor={frameSelectId} className={ledgerCss.surfSelectLabel}>
                {surfT.frameCountLabel}
              </label>
              <span className={ledgerCss.selectWrap}>
                <select
                  id={frameSelectId}
                  className={ledgerCss.surfSelect}
                  value={String(selectedFrameCount)}
                  disabled={!remote || savingSurf}
                  onChange={(event) => {
                    const parsed = Number(event.currentTarget.value)
                    if (Number.isFinite(parsed)) onChangeSurfFrameCount(parsed)
                  }}
                >
                  {frameCountOptions.map(count => (
                    <option key={count} value={String(count)}>
                      {surfT.frameCountOption(count)}
                    </option>
                  ))}
                </select>
                <SelectChevron />
              </span>
            </div>
          </div>

          <p className={ledgerCss.surfMethodNote}>{surfT.methodReadout(selectedFrameCount)}</p>

          <div className={qqCss.surfStatusBar}>
            <div className={qqCss.surfStatusMeta}>
              <span className={qqCss.statusReadout} data-tone={surfPillMeta.tone}>
                {surfPillMeta.label}
              </span>
              {douyinCooldownLabel && (
                <span className={qqCss.statusReadout} data-tone="warning">
                  {douyinCooldownLabel}
                </span>
              )}
              {overview && (
                <span className={lifeCss.note}>
                  {t.surfBudget(overview.surfConfig.dailyTokensUsed, overview.surfConfig.dailyTokensCap)}
                </span>
              )}
            </div>
            {remote && (
              <div className={ledgerCss.surfActionRow}>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={biliTriggerDisabled}
                  {...(biliTriggerTitle !== undefined ? { title: biliTriggerTitle } : {})}
                  onClick={handleTriggerBili}
                >
                  {biliBusy ? t.surfTriggeringButton : t.surfTriggerButton}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={douyinTriggerDisabled}
                  {...(douyinTriggerTitle !== undefined ? { title: douyinTriggerTitle } : {})}
                  onClick={handleTriggerDouyin}
                >
                  {douyinBusy ? surfT.douyinTriggeringButton : surfT.douyinTriggerButton}
                </Button>
              </div>
            )}
          </div>

          {surfSkipReason && (
            <p className={ledgerCss.surfSkipNote}>{t.surfLastReason(surfSkipReason)}</p>
          )}

          <div className={ledgerCss.surfFilterBar}>
            <div className={ledgerCss.surfFilterWrap}>
              <SegmentedControl<QqSurfPlatformFilter>
                id={filterControlId}
                label={surfT.filterGroupAria}
                value={platformFilter}
                options={PLATFORM_FILTERS.map(filter => ({
                  value: filter,
                  label: surfT.filterOptionLabel(filter, filterCounts[filter]),
                }))}
                onChange={handlePlatformFilterChange}
                className={ledgerCss.surfFilterControl}
              />
            </div>
            {remote && onRefreshLedger && (
              <Button
                size="sm"
                variant="outline"
                disabled={refreshingLedger}
                onClick={onRefreshLedger}
              >
                {refreshingLedger ? surfT.refreshingButton : surfT.refreshButton}
              </Button>
            )}
          </div>

          {surfListBody}
          {visibleSurfItems.length > 3 && (
            <div className={qqCss.moreRow}>
              <Button size="sm" variant="ghost" aria-expanded={showAllActivity} onClick={handleToggleShowAllActivity}>
                {showAllActivity ? t.collapseList : t.expandList(visibleSurfItems.length - 3)}
              </Button>
            </div>
          )}
        </div>
      </HomeCard>

      <QqMemoriesCard remote={remote} locale={locale} />

      <HomeCard
        title={t.socialCardTitle}
        extra={(
          <span className={qqCss.statusReadout} data-tone="success">
            {t.socialIsolatedTag}
          </span>
        )}
      >
        {peersBody}
      </HomeCard>
    </div>
  )
}
