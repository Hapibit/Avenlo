/** Composer takeover for one pending approval waterfall. */
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Button, StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ApprovalComposerProps, ApprovalDecision, PendingApproval } from './contract/slots.ts'
import css from './ApprovalPanel.module.css'

/**
 * Render one pending approval and its optional Tool-owned detail.
 * @param props - selector-matched request and standard Slot props.
 * @returns The approval composer takeover.
 */
export function ApprovalPanel(props: ApprovalComposerProps) {
  const approval = props.matched
  const detail = approval.callId === undefined
    ? null
    : props.renderSlot('conversation.approval.detail', { callId: approval.callId })
  const reason = approval.displayReason === undefined ? approval.reason : props.resolveReason(approval.displayReason)
  return <ApprovalFlow key={approval.key} pending={approval} reason={reason} detail={detail} t={props.t} />
}

function ApprovalFlow({ pending, reason, detail, t }: {
  pending: PendingApproval
  reason: string | undefined
  detail: ReactNode
  t: ApprovalComposerProps['t']
}) {
  const [answered, setAnswered] = useState(false)
  const [feedback, setFeedback] = useState('')
  const waiting = useRef(false)
  const active = useRef(true)
  const composing = useRef(false)
  const compositionEnded = useRef(false)
  useEffect(() => {
    active.current = true
    return () => { active.current = false }
  }, [])
  const answer = (decision: ApprovalDecision): void => {
    if (waiting.current || !pending.answerable) return
    waiting.current = true
    setAnswered(true)
    void pending.answer(decision).catch(() => {
      if (!active.current || !pending.answerable) return
      waiting.current = false
      setAnswered(false)
    })
  }
  const reject = (): void => {
    const trimmed = feedback.trim()
    answer(trimmed.length > 0 ? { outcome: 'rejected', feedback: trimmed } : 'rejected')
  }
  const feedbackKeydown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== 'Enter') return
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
    // oxlint-disable-next-line typescript/no-deprecated -- IME 229 covers engines without isComposing.
    if (event.repeat || composing.current || compositionEnded.current || event.nativeEvent.isComposing || event.keyCode === 229) return
    if (feedback.trim().length === 0) return
    event.preventDefault()
    event.stopPropagation()
    reject()
  }
  const keydown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const element = event.target as Element
    if (event.defaultPrevented || !event.currentTarget.contains(document.activeElement)
      || element.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]') !== null) return
    if (event.key !== 'Enter' && event.key !== 'Escape') return
    if (event.key === 'Enter' && element.closest('button, a[href], [role="button"]') !== null) return
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
    event.preventDefault()
    event.stopPropagation()
    // oxlint-disable-next-line typescript/no-deprecated -- IME 229 covers engines without isComposing.
    if (event.repeat || composing.current || compositionEnded.current || event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Enter') answer('allowed-once')
    else reject()
  }
  const hasFeedback = feedback.trim().length > 0
  return (
    <div className={css.root} data-approval-key={pending.key} aria-busy={answered}
      onKeyDown={keydown}
      onKeyUpCapture={() => { compositionEnded.current = false }}
      onCompositionStartCapture={() => { composing.current = true }}
      onCompositionEndCapture={() => { composing.current = false; compositionEnded.current = true }}>
      <div className={css.card}>
        <div className={css.strip}><StateDot state={answered ? 'ongoing' : 'warning'} />{t('waiting')}</div>
        <div
          className={css.body}
          data-approval-scroll=""
          tabIndex={0}
          role="group"
          aria-label={t('detail.aria')}
        >
          <div className={css.headline}>{reason ?? t('escalation', { toolName: pending.toolName })}</div>
          {detail !== null && <div className={css.command}>{detail}</div>}
        </div>
        <div className={css.feedbackRow}>
          <input
            type="text"
            className={css.feedbackInput}
            value={feedback}
            disabled={answered}
            placeholder={t('rejectFeedback.placeholder')}
            aria-label={t('rejectFeedback.aria')}
            onChange={(event) => { setFeedback(event.target.value) }}
            onKeyDown={feedbackKeydown}
          />
        </div>
        <div className={css.actionRow}>
          <Button variant="outline" className={css.reject} disabled={answered} onClick={reject}>
            {hasFeedback ? t('rejectWithFeedback') : t('reject')}
          </Button>
          <div className={css.allowGroup}>
            <Button variant="outline" disabled={answered} onClick={() => { answer('allowed-session') }}>
              {t('allowSession')}
            </Button>
            <Button variant="primary" disabled={answered} onClick={() => { answer('allowed-once') }}>
              {t('allowOnce')}
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
}
