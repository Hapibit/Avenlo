/** Conversation popover pending-cues/drafts summary strip with inline one-click consolidation. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type React from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { CompanionCapsuleRuntime } from './CompanionCapsule.tsx'
import { formatConsolidationSkippedReason } from './MemoryDigestCard.tsx'
import type { NS } from './locales.ts'
import { formatFriendlyMemoryError } from './ui-helpers.ts'
import css from './MemoryEntry.module.css'

/** Props accepted by {@link ConversationPendingStrip}. */
export interface ConversationPendingStripProps {
  readonly t: TranslateNS<typeof NS>
  readonly ready: boolean
  readonly approvedTotal: number
  readonly drafts: number
  readonly cues: number
  readonly sessionId: SessionId | undefined
  readonly consolidateNow: CompanionCapsuleRuntime['consolidateNow']
  readonly onConsolidated: () => void
}

/**
 * Render the session popover pending counts summary with an inline consolidate trigger when cues exist.
 * @param props - Counts, target session id, consolidate callback, and refresh hook.
 * @returns Compact pending summary banner with inline consolidation feedback.
 */
export function ConversationPendingStrip({
  t,
  ready,
  approvedTotal,
  drafts,
  cues,
  sessionId,
  consolidateNow,
  onConsolidated,
}: ConversationPendingStripProps): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ readonly kind: 'done' | 'error'; readonly text: string } | null>(null)
  const activeSessionRef = useRef<SessionId | undefined>(sessionId)
  const mountedRef = useRef(true)
  const controllerRef = useRef<AbortController | null>(null)

  useEffect(() => {
    mountedRef.current = true
    activeSessionRef.current = sessionId
    setBusy(false)
    setNotice(null)
    return () => {
      mountedRef.current = false
      controllerRef.current?.abort()
      controllerRef.current = null
    }
  }, [sessionId])

  const canConsolidate = cues > 0 && sessionId !== undefined && consolidateNow !== undefined
  const handleConsolidate = useCallback(() => {
    if (cues <= 0 || busy || sessionId === undefined || consolidateNow === undefined) return
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    const targetSessionId = sessionId
    setBusy(true)
    setNotice(null)
    void consolidateNow(targetSessionId, 'manual', controller.signal).then(
      (result) => {
        if (controllerRef.current === controller) controllerRef.current = null
        if (!mountedRef.current || controller.signal.aborted || activeSessionRef.current !== targetSessionId) return
        setBusy(false)
        const text = result.skippedReason !== undefined && result.skippedReason.trim().length > 0
          ? t('heroConsolidateSkippedHint', { reason: formatConsolidationSkippedReason(t, result.skippedReason) })
          : t('heroConsolidateDoneHint', { committed: result.committed.length, drafts: result.drafts.length })
        setNotice({ kind: 'done', text })
        onConsolidated()
      },
      (error: unknown) => {
        if (controllerRef.current === controller) controllerRef.current = null
        if (!mountedRef.current || controller.signal.aborted || activeSessionRef.current !== targetSessionId) return
        setBusy(false)
        setNotice({ kind: 'error', text: formatFriendlyMemoryError(error, t('digestActionFailed')) })
      },
    )
  }, [busy, consolidateNow, cues, onConsolidated, sessionId, t])

  return (
    <div className={css.pendingSummary} data-avenlo-memory-pending-summary="">
      <div className={css.pendingSummaryRow}>
        <span className={css.pendingSummaryCounts}>
          <span>{t('conversationSavedCount', { count: approvedTotal })}</span>
          {drafts > 0 && <span>{t('conversationPendingDrafts', { count: drafts })}</span>}
          {cues > 0 && <span>{t('capsuleCueBadge', { count: cues })}</span>}
        </span>
        {canConsolidate && (
          <Button
            size="sm"
            variant="outline"
            className={css.pendingConsolidateBtn}
            disabled={!ready || busy}
            data-avenlo-popover-consolidate=""
            onClick={handleConsolidate}
          >
            {t(busy ? 'popoverConsolidatingBtn' : 'popoverConsolidateNowBtn')}
          </Button>
        )}
      </div>
      {cues > 0 && (
        <span className={css.pendingSummaryHint}>
          {t(canConsolidate ? 'conversationPendingCueInlineHint' : 'conversationPendingCueHint')}
        </span>
      )}
      {notice !== null && (
        <span
          className={notice.kind === 'error' ? css.pendingSummaryError : css.pendingSummaryStatus}
          role={notice.kind === 'error' ? 'alert' : 'status'}
        >
          {notice.text}
        </span>
      )}
    </div>
  )
}
