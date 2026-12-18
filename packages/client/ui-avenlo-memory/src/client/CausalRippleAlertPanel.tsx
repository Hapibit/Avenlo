/** 可操作的因果连锁波纹告警（Causal Belief Ripple）与四级冲突仲裁闭环面板。 */
import { useState } from 'react'
import type React from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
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
                                onClick={() => {
                                  setConfirmDeactivateKey(null)
                                  onDeactivateTarget(proposal.targetRecordId, alert.id)
                                }}
                              >
                                {t('rippleConfirmDeactivateBtn')}
                              </Button>
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={busy}
                                onClick={() => { setConfirmDeactivateKey(null) }}
                              >
                                {t('cancelSettings')}
                              </Button>
                            </>
                          ) : (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={busy}
                              onClick={() => { setConfirmDeactivateKey(confirmKey) }}
                            >
                              {t('rippleDeactivateBtn')}
                            </Button>
                          ))}
                          {onDismissAlert !== undefined && (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={busy}
                              onClick={() => {
                                setConfirmDeactivateKey(null)
                                onDismissAlert(alert.id, proposal.targetRecordId)
                              }}
                            >
                              {t('rippleDismissBtn')}
                            </Button>
                          )}
                          {onLocateText !== undefined && proposal.targetText.trim().length > 0 && (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={busy}
                              onClick={() => { onLocateText(proposal.targetText.slice(0, 32)) }}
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
                    onClick={() => { onResolveConflict(pair.olderId, pair.newerId, 'keep_newer') }}
                  >
                    {t('conflictKeepNewerBtn')}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => { onResolveConflict(pair.olderId, pair.newerId, 'keep_older') }}
                  >
                    {t('conflictKeepOlderBtn')}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => { onResolveConflict(pair.olderId, pair.newerId, 'coexist_evolved') }}
                  >
                    {t('conflictCoexistBtn')}
                  </Button>
                  {onLocateText !== undefined && pair.newerText.trim().length > 0 && (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => { onLocateText(pair.newerText.slice(0, 32)) }}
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
