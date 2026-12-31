/** Lightweight Apple Sequoia active-recall self-test modal for due study review items. */
import type React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button, Modal, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { MemoryId, MemoryRecord } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { MemoryKey, NS } from './locales.ts'
import type { MemoryDueStudyReviewItem } from './types.ts'
import { formatFriendlyMemoryError } from './ui-helpers.ts'
import css from './StudyReviewModal.module.css'

/** Props accepted by {@link StudyReviewModal}. */
export interface StudyReviewModalProps {
  readonly open: boolean
  readonly t: TranslateNS<typeof NS>
  readonly items: readonly MemoryDueStudyReviewItem[]
  readonly onRate: (
    id: MemoryId,
    rating: 1 | 2 | 3 | 4,
    signal: AbortSignal,
  ) => Promise<{ promotedToMastered?: boolean }>
  readonly onClose: () => void
  readonly onCompleted?: (() => void) | undefined
}

const RATING_OPTIONS: readonly {
  readonly rating: 1 | 2 | 3 | 4
  readonly key: MemoryKey
  readonly tone: 'again' | 'hard' | 'good' | 'easy'
}[] = [
  { rating: 1, key: 'studyReviewRateAgain', tone: 'again' },
  { rating: 2, key: 'studyReviewRateHard', tone: 'hard' },
  { rating: 3, key: 'studyReviewRateGood', tone: 'good' },
  { rating: 4, key: 'studyReviewRateEasy', tone: 'easy' },
]

function studyKindLabelKey(kind: MemoryRecord['kind']): MemoryKey | undefined {
  switch (kind) {
    case 'mistake':
      return 'studyReviewKindMistake'
    case 'weak_concept':
      return 'studyReviewKindWeak'
    case 'misconception':
      return 'studyReviewKindMisconception'
    case 'reviewed_concept':
      return 'studyReviewKindReviewedConcept'
    case 'template':
      return 'studyReviewKindTemplate'
    case 'study_goal':
      return 'studyReviewKindGoal'
    default:
      return undefined
  }
}

function buildRecallPromptClue(record: MemoryRecord, fallback: string): string {
  const topic = typeof record.topic === 'string' ? record.topic.trim() : ''
  if (topic.length > 0) return topic
  const cleaned = record.text.replaceAll(/\s+/gu, ' ').trim()
  const chars = Array.from(cleaned)
  if (chars.length <= 16) return fallback
  const separatorIdx = cleaned.search(/[：:，,。；;？?\n]/u)
  if (separatorIdx >= 4 && separatorIdx <= 24) {
    return `${cleaned.slice(0, separatorIdx)}…`
  }
  return `${chars.slice(0, 14).join('')}…`
}

/**
 * Present one due learning item at a time with masked answer content until revealed,
 * then record the user's 4-level recall rating and advance automatically through the queue.
 * @param props - Modal open flag, due study queue, rating handler, and close callback.
 * @returns Accessible active-recall self-test modal.
 */
export function StudyReviewModal({
  open,
  t,
  items,
  onRate,
  onClose,
  onCompleted,
}: StudyReviewModalProps): React.JSX.Element {
  const [queue, setQueue] = useState<readonly MemoryDueStudyReviewItem[]>(() => (open ? items : []))
  const [currentIndex, setCurrentIndex] = useState(0)
  const [revealed, setRevealed] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [reviewedCount, setReviewedCount] = useState(0)
  const [masteredCount, setMasteredCount] = useState(0)
  const [finished, setFinished] = useState(false)
  const [errorDetail, setErrorDetail] = useState<string | null>(null)
  const opControllerRef = useRef<AbortController | null>(null)
  const wasOpenRef = useRef(open)

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setQueue(items)
      setCurrentIndex(0)
      setRevealed(false)
      setSubmitting(false)
      setReviewedCount(0)
      setMasteredCount(0)
      setFinished(false)
      setErrorDetail(null)
    }
    if (!open && wasOpenRef.current) {
      opControllerRef.current?.abort()
      opControllerRef.current = null
    }
    wasOpenRef.current = open
  }, [open, items])

  useEffect(() => () => {
    opControllerRef.current?.abort()
    opControllerRef.current = null
  }, [])

  const currentItem = queue[currentIndex]
  const totalCount = queue.length
  const clueTitle = useMemo(() => (
    currentItem === undefined
      ? ''
      : buildRecallPromptClue(currentItem.record, t('studyReviewTopicFallback'))
  ), [currentItem, t])

  const handleClose = useCallback((): void => {
    if (submitting) return
    opControllerRef.current?.abort()
    opControllerRef.current = null
    onClose()
  }, [onClose, submitting])

  const handleReveal = useCallback((): void => {
    setRevealed(true)
  }, [])

  const handleRate = (rating: 1 | 2 | 3 | 4): void => {
    if (submitting || currentItem === undefined) return
    const controller = new AbortController()
    opControllerRef.current?.abort()
    opControllerRef.current = controller
    setSubmitting(true)
    setErrorDetail(null)
    void onRate(currentItem.record.id, rating, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return
        const nextReviewed = reviewedCount + 1
        const nextMastered = masteredCount + (result.promotedToMastered === true ? 1 : 0)
        setReviewedCount(nextReviewed)
        setMasteredCount(nextMastered)
        setRevealed(false)
        if (currentIndex + 1 >= queue.length) {
          setFinished(true)
          onCompleted?.()
        } else {
          setCurrentIndex(prev => prev + 1)
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        setErrorDetail(formatFriendlyMemoryError(error, t('studyReviewFailed')))
      })
      .finally(() => {
        if (opControllerRef.current === controller) {
          opControllerRef.current = null
          if (!controller.signal.aborted) setSubmitting(false)
        }
      })
  }

  const kindKey = currentItem === undefined ? undefined : studyKindLabelKey(currentItem.record.kind)

  return (
    <Modal
      open={open}
      title={t('studyReviewModalTitle')}
      closeLabel={t('close')}
      onClose={handleClose}
      className={css.modal ?? ''}
      footer={
        finished || totalCount === 0 ? (
          <Button variant="primary" data-modal-autofocus onClick={handleClose}>
            {t('studyReviewCompleteClose')}
          </Button>
        ) : !revealed && currentItem !== undefined ? (
          <div className={css.footerActions}>
            <Button variant="ghost" disabled={submitting} onClick={handleClose}>
              {t('close')}
            </Button>
            <Button variant="primary" data-modal-autofocus onClick={handleReveal}>
              {t('studyReviewRevealBtn')}
            </Button>
          </div>
        ) : (
          <Button variant="ghost" disabled={submitting} onClick={handleClose}>
            {t('close')}
          </Button>
        )
      }
    >
      <div className={css.body} data-avenlo-study-review-modal="">
        {totalCount === 0 ? (
          <p className={css.emptyText}>{t('studyReviewEmpty')}</p>
        ) : finished ? (
          <div className={css.completeCard} role="status" data-avenlo-study-review-complete="">
            <div className={css.completeBadge} aria-hidden="true">✓</div>
            <h3 className={css.completeTitle}>{t('studyReviewCompleteTitle')}</h3>
            <p className={css.completeBody}>
              {t('studyReviewCompleteBody', { count: reviewedCount })}
            </p>
            {masteredCount > 0 && (
              <span className={css.masteredPill}>
                {t('studyReviewCompleteMastered', { count: masteredCount })}
              </span>
            )}
          </div>
        ) : currentItem !== undefined ? (
          <>
            <div className={css.metaRow}>
              <span className={css.progressPill}>
                {t('studyReviewProgress', { current: currentIndex + 1, total: totalCount })}
              </span>
              {kindKey !== undefined && <Tag tone="info">{t(kindKey)}</Tag>}
              {currentItem.record.mastery === 'mastered' && (
                <Tag tone="info">{t('studyReviewMasteredBadge')}</Tag>
              )}
            </div>

            <div className={css.promptCard}>
              <h3 className={css.clueHeading}>{clueTitle}</h3>
              <p className={css.promptHint}>{t('studyReviewPromptHint')}</p>
            </div>

            {!revealed ? (
              <div className={css.maskedSheet} data-avenlo-study-review-masked="true">
                <p className={css.maskedNotice}>{t('studyReviewMaskedNotice')}</p>
              </div>
            ) : (
              <div className={css.answerSection} data-avenlo-study-review-revealed="true">
                <div className={css.answerSheet}>
                  <p className={css.answerText}>{currentItem.record.text}</p>
                </div>
                <div className={css.ratingBlock}>
                  <p className={css.ratePrompt}>{t('studyReviewRatePrompt')}</p>
                  <div className={css.ratingGrid}>
                    {RATING_OPTIONS.map(option => (
                      <button
                        key={option.rating}
                        type="button"
                        className={css.ratingBtn}
                        data-tone={option.tone}
                        disabled={submitting}
                        onClick={() => { handleRate(option.rating) }}
                      >
                        {t(option.key)}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {errorDetail !== null && (
              <p className={css.errorLine} role="alert">{errorDetail}</p>
            )}
          </>
        ) : null}
      </div>
    </Modal>
  )
}
