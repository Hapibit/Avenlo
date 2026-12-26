/** 可操作的因果连锁波纹告警（Causal Belief Ripple）与四级冲突仲裁闭环面板。 */
import { useCallback, useState } from 'react'
import type React from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  CausalRippleAlert,
  ConflictArbitrationAction,
  MemoryContradictionPair,
  MemoryId,
} from '@deepseek-ai/dsh-avenlo-memory/types'
import type { NS } from './locales.ts'
import css from './CausalRippleAlertPanel.module.css'

/** {@link CausalRippleAlertPanel} 组件属性。 */
export interface CausalRippleAlertPanelProps {
  readonly t: TranslateNS<typeof NS>
  readonly rippleAlerts: readonly CausalRippleAlert[]
  readonly contradictions?: readonly MemoryContradictionPair[]
  readonly busy?: boolean
  readonly onDeactivateTarget?: (targetRecordId: MemoryId, alertId: string) => void
  readonly onDismissAlert?: (alertId: string, targetRecordId?: MemoryId) => void
  readonly onLocateText?: (queryText: string) => void
  readonly onResolveConflict?: (
    olderId: MemoryId,
    newerId: MemoryId,
    action: ConflictArbitrationAction,
  ) => void
}

/** 展示因果波纹受波及记忆提案及真实冲突对，并提供一键停用、忽略、定位与四级仲裁操作。 */
export function CausalRippleAlertPanel(props: CausalRippleAlertPanelProps): React.ReactElement | null {
  const {
    t,
    rippleAlerts,
    contradictions = [],
    busy = false,
    onDeactivateTarget,
    onDismissAlert,
    onLocateText,
    onResolveConflict,
  } = props
  const [confirmDeactivateKey, setConfirmDeactivateKey] = useState<string | null>(null)

  const handleConfirmDeactivateClick = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const targetId = event.currentTarget.dataset.targetId as MemoryId | undefined
    const alertId = event.currentTarget.dataset.alertId
    setConfirmDeactivateKey(null)
    if (targetId !== undefined && alertId !== undefined) onDeactivateTarget?.(targetId, alertId)
  }, [onDeactivateTarget])
  const handleCancelDeactivateClick = useCallback(() => { setConfirmDeactivateKey(null) }, [])
  const handleRequestDeactivateClick = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const key = event.currentTarget.dataset.confirmKey
    if (key !== undefined) setConfirmDeactivateKey(key)
  }, [])
  const handleDismissAlertClick = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const alertId = event.currentTarget.dataset.alertId
    const targetId = event.currentTarget.dataset.targetId as MemoryId | undefined
    setConfirmDeactivateKey(null)
    if (alertId !== undefined) onDismissAlert?.(alertId, targetId)
  }, [onDismissAlert])
  const handleLocateClick = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const query = event.currentTarget.dataset.locateQuery
    if (query !== undefined) onLocateText?.(query)
  }, [onLocateText])
  const handleResolveConflictClick = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const olderId = event.currentTarget.dataset.olderId as MemoryId | undefined
    const newerId = event.currentTarget.dataset.newerId as MemoryId | undefined
    const action = event.currentTarget.dataset.action as ConflictArbitrationAction | undefined
    if (olderId !== undefined && newerId !== undefined && action !== undefined) {
      onResolveConflict?.(olderId, newerId, action)
    }
  }, [onResolveConflict])

  const activeAlerts = rippleAlerts.filter(alert => alert.proposals.length > 0)
  if (activeAlerts.length === 0 && contradictions.length === 0) return null

  return (
    <section
      className={css.panel}
      aria-label={activeAlerts.length > 0 ? t('ripplePanelTitle') : t('conflictPanelTitle')}
      data-avenlo-causal-ripple-panel=""
    >
      {activeAlerts.length > 0 && (
        <>
          <div className={css.header}>
            <strong className={css.title}>{t('ripplePanelTitle')}</strong>
            <span className={css.hint}>{t('ripplePanelHint')}</span>
          </div>
          <ul className={css.alertList}>
            {activeAlerts.map(alert => (
              <li key={alert.id} className={css.alertCard} data-ripple-alert-id={alert.id}>
                <div className={css.triggerLine}>
                  <span className={css.triggerLabel}>{t('rippleTriggerPrefix')}</span>
                  <strong>{alert.triggerText}</strong>
                </div>
                <ul className={css.proposalList}>
                  {alert.proposals.map((proposal) => {
                    const confirmKey = `${alert.id}:${proposal.targetRecordId}`
                    const confirming = confirmDeactivateKey === confirmKey
                    return (
                      <li key={proposal.targetRecordId} className={css.proposalRow} data-ripple-target-id={proposal.targetRecordId}>
                        <div className={css.proposalMeta}>
                          <span className={css.hopBadge}>{t('rippleHopTag', { hop: proposal.hopDistance })}</span>
                          <span>{proposal.reason}</span>
                        </div>
                        <p className={css.targetText}>{proposal.targetText}</p>
                        <div className={css.actions}>
                          {onDeactivateTarget !== undefined && (confirming ? (
                            <>
                              <Button
                                size="sm"
                                variant="primary"
                                disabled={busy}
                                data-target-id={proposal.targetRecordId}
                                data-alert-id={alert.id}
                                onClick={handleConfirmDeactivateClick}
                              >
                                {t('rippleConfirmDeactivateBtn')}
                              </Button>
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={busy}
                                onClick={handleCancelDeactivateClick}
                              >
                                {t('cancelSettings')}
                              </Button>
                            </>
                          ) : (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={busy}
                              data-confirm-key={confirmKey}
                              onClick={handleRequestDeactivateClick}
                            >
                              {t('rippleDeactivateBtn')}
                            </Button>
                          ))}
                          {onDismissAlert !== undefined && (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={busy}
                              data-alert-id={alert.id}
                              data-target-id={proposal.targetRecordId}
                              onClick={handleDismissAlertClick}
                            >
                              {t('rippleDismissBtn')}
                            </Button>
                          )}
                          {onLocateText !== undefined && proposal.targetText.trim().length > 0 && (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={busy}
                              data-locate-query={proposal.targetText.slice(0, 32)}
                              onClick={handleLocateClick}
                            >
                              {t('rippleLocateBtn')}
                            </Button>
                          )}
                        </div>
                      </li>
                    )
                  })}
                </ul>
              </li>
            ))}
          </ul>
        </>
      )}

      {contradictions.length > 0 && onResolveConflict !== undefined && (
        <>
          <div className={css.header}>
            <strong className={css.title}>{t('conflictPanelTitle')}</strong>
          </div>
          <ul className={css.alertList}>
            {contradictions.map(pair => (
              <li key={pair.key} className={css.alertCard} data-conflict-pair-key={pair.key}>
                <div className={css.conflictGrid}>
                  <div className={css.conflictCell}>
                    <span className={css.conflictLabel}>{t('healthContradictionOlder')}</span>
                    <p className={css.conflictText}>{pair.olderText}</p>
                  </div>
                  <div className={css.conflictCell}>
                    <span className={css.conflictLabel}>{t('healthContradictionNewer')}</span>
                    <p className={css.conflictText}>{pair.newerText}</p>
                  </div>
                </div>
                <div className={css.actions}>
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={busy}
                    data-older-id={pair.olderId}
                    data-newer-id={pair.newerId}
                    data-action="keep_newer"
                    onClick={handleResolveConflictClick}
                  >
                    {t('conflictKeepNewerBtn')}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    data-older-id={pair.olderId}
                    data-newer-id={pair.newerId}
                    data-action="keep_older"
                    onClick={handleResolveConflictClick}
                  >
                    {t('conflictKeepOlderBtn')}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    data-older-id={pair.olderId}
                    data-newer-id={pair.newerId}
                    data-action="coexist_evolved"
                    onClick={handleResolveConflictClick}
                  >
                    {t('conflictCoexistBtn')}
                  </Button>
                  {onLocateText !== undefined && pair.newerText.trim().length > 0 && (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      data-locate-query={pair.newerText.slice(0, 32)}
                      onClick={handleLocateClick}
                    >
                      {t('rippleLocateBtn')}
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  )
}
