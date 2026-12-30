import type React from 'react'
import { useCallback, useMemo, useRef } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { useAvenloVirtualizer } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { HomeCard } from '../HomeCard.tsx'
import lifeCss from '../LifestylePanels.module.css'
import type { QqLocale, QqTranslator } from './locales.ts'
import { createQqChatTranslator } from './qq-chat-locales.ts'
import type { QqCompanionUiRemote, QqPeerProfile } from './qq-contract.ts'
import qqCss from './QqCompanionPane.module.css'
import ledgerCss from './QqLedgerPanel.module.css'
import { QqMemoriesCard } from './QqMemoriesCard.tsx'

const LEDGER_VIRTUAL_THRESHOLD = 30
const PEER_ROW_ESTIMATE_PX = 68
const LEDGER_VIEWPORT_HEIGHT_PX = 480

interface VirtualPosition {
  readonly index: number
  readonly start: number
}

/** Props accepted by `QqLedgerPanel`. */
export interface QqLedgerPanelProps {
  readonly panelId: string
  readonly tabId: string
  readonly remote?: QqCompanionUiRemote | undefined
  readonly locale: QqLocale
  readonly t: QqTranslator
  readonly peerProfiles: readonly QqPeerProfile[]
  readonly busyScopeKeys: ReadonlySet<string>
  readonly refreshingLedger?: boolean | undefined
  readonly onRefreshLedger?: (() => void) | undefined
  readonly onClearSocialScope: (scopeKey: string) => void
}

/**
 * Render the QQ Memories & Friends subtab containing curated memory controls and isolated social peer scopes.
 * @param props - Panel identity, Remote bridge, isolated peers, and refresh/clear callbacks.
 * @returns Memories and isolated social ledger tabpanel element.
 */
export function QqLedgerPanel(props: QqLedgerPanelProps): React.JSX.Element {
  const {
    panelId,
    tabId,
    remote,
    locale,
    t,
    peerProfiles,
    busyScopeKeys,
    refreshingLedger = false,
    onRefreshLedger,
    onClearSocialScope,
  } = props

  const chatT = useMemo(() => createQqChatTranslator(locale), [locale])
  const peerScrollRef = useRef<HTMLDivElement | null>(null)

  const handleClearScopeClick = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const scopeKey = event.currentTarget.dataset.scopeKey
    if (scopeKey !== undefined) onClearSocialScope(scopeKey)
  }, [onClearSocialScope])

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
      <QqMemoriesCard remote={remote} locale={locale} />

      <HomeCard
        title={t.socialCardTitle}
        extra={(
          <div className={lifeCss.actions}>
            <span className={qqCss.statusReadout} data-tone="success">
              {t.socialIsolatedTag}
            </span>
            {remote && onRefreshLedger && (
              <Button
                size="sm"
                variant="outline"
                disabled={refreshingLedger}
                onClick={onRefreshLedger}
              >
                {refreshingLedger ? chatT.refreshingButton : chatT.refreshButton}
              </Button>
            )}
          </div>
        )}
      >
        {peersBody}
      </HomeCard>
    </div>
  )
}
