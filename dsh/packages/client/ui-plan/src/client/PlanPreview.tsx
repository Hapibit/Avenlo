/** Markdown viewer for logged plans and temporary review documents with optional revision feedback. */
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { Button, FileTypeIcon, MarkdownText } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from './plan-resource.ts'
import type { PlanPreviewInjected } from './index.ts'
import { isReviewPreviewAddress } from './review-preview.ts'
import { planFailureLine } from './failure-line.ts'
import css from './PlanPreview.module.css'

type PlanPreviewProps =
  PropsRuntime<'sidebar.right.pane.tab'>
  & Partial<InjectFace<PlanPreviewInjected>>
  & PropsLocale<'plan'>

/**
 * Render the submitted plan with its complete Markdown and an optional
 * lightweight revision-note bar that sends feedback back to the conversation.
 * @param props - Framework-bound tab identity, resource, optional feedback submitter, and copy.
 * @returns the plan document or a localized loading/failure state.
 */
export function PlanPreview({ useTabInfo, useResource, submitFeedback, t }: PlanPreviewProps) {
  const tab = useTabInfo()
  const resource = useResource<'plan'>(tab.tab.navigation.address)
  const temporary = isReviewPreviewAddress(tab.tab.navigation.address)
  const params = tab.tab.navigation.params
  const plan = temporary ? (params !== undefined && 'planReview' in params ? params.planReview : undefined) : resource.value
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [status, setStatus] = useState<{ readonly kind: 'sent' } | { readonly kind: 'error'; readonly detail: string } | null>(null)
  const aliveRef = useRef(true)

  useEffect(() => {
    aliveRef.current = true
    return () => { aliveRef.current = false }
  }, [])

  const labels = useMemo(() => ({
    code: { copyLabel: t('copy'), copiedLabel: t('copied'), toolbarLabels: { codeLabel: t('codeBlock.title'), wrapLabel: t('codeBlock.wrap'), unwrapLabel: t('codeBlock.unwrap') } },
    footnotes: t('markdown.footnotes'),
  }), [t])
  if (plan === undefined) return (
    <div className={css.message} role="status">
      {temporary ? t('preview.expired') : resource.status === 'none' ? t('preview.unavailable')
        : resource.status === 'failed' ? t('preview.failed') : t('preview.loading')}
      {!temporary && resource.failure !== undefined && <p>{planFailureLine(t, resource.failure)}</p>}
    </div>
  )

  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    const trimmed = draft.trim()
    if (submitFeedback === undefined || sending || trimmed.length === 0) return
    setSending(true)
    setStatus(null)
    const composed = t('preview.feedback.prompt', { title: plan.title, feedback: trimmed })
    void submitFeedback(composed).then((failure) => {
      if (!aliveRef.current) return
      setSending(false)
      if (failure === null) {
        setDraft('')
        setStatus({ kind: 'sent' })
      } else {
        setStatus({ kind: 'error', detail: failure })
      }
    }, (reason: unknown) => {
      if (!aliveRef.current) return
      setSending(false)
      setStatus({ kind: 'error', detail: reason instanceof Error ? reason.message : String(reason) })
    })
  }

  return (
    <section className={css.previewShell} data-plan-preview={'callId' in plan ? plan.callId : tab.tab.navigation.address} aria-label={plan.title}>
      <div className={css.preview}>
        <div className={css.document}><MarkdownText text={plan.markdown} labels={labels} /></div>
      </div>
      {submitFeedback !== undefined && (
        <form className={css.feedbackBar} onSubmit={handleSubmit}>
          <div className={css.feedbackRow}>
            <input
              type="text"
              className={css.feedbackInput}
              value={draft}
              disabled={sending}
              placeholder={t('preview.feedback.placeholder')}
              aria-label={t('preview.feedback.aria')}
              onChange={(event) => {
                setDraft(event.target.value)
                if (status !== null) setStatus(null)
              }}
            />
            <Button
              type="submit"
              variant="outline"
              disabled={sending || draft.trim().length === 0}
            >
              {sending ? t('preview.feedback.sending') : t('preview.feedback.send')}
            </Button>
          </div>
          {status !== null && (
            <div
              className={status.kind === 'error' ? css.feedbackError : css.feedbackSent}
              role="status"
              title={status.kind === 'error' ? status.detail : undefined}
            >
              {t(status.kind === 'error' ? 'preview.feedback.failed' : 'preview.feedback.sent')}
            </div>
          )}
        </form>
      )}
    </section>
  )
}

/**
 * Display a plain file icon and the heading in its tab after resource recovery.
 * @param props - Framework-bound tab identity and resource reader.
 * @returns a decorative file icon followed by the recovered title or initial localized label.
 */
export function PlanTitle({ useTabInfo, useResource }: PropsRuntime<'sidebar.right.pane.tab.title'>) {
  const tab = useTabInfo()
  const resource = useResource<'plan'>(tab.tab.navigation.address)
  const params = tab.tab.navigation.params
  const plan = isReviewPreviewAddress(tab.tab.navigation.address)
    ? (params !== undefined && 'planReview' in params ? params.planReview : undefined) : resource.value
  return <><FileTypeIcon kind="other" size={16} className={css.titleIcon} />{plan?.title ?? tab.tab.title}</>
}
