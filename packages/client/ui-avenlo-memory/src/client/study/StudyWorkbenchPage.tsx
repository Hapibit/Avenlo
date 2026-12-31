/**
 * Full-screen Study Workbench (`main` slot `'avenlo-study'`).
 * Opens directly into live learning progress, retention telemetry, concept deck,
 * misconception book, and active-recall modal, launching dedicated learning sessions
 * (`study-scaffold` / `study-socratic`) without disturbing regular work chats.
 */
import type React from 'react'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  CLIENT_STUDY_FIELD_LIMITS,
  type StudyPromptEventDetail,
  type StudySourceRef,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type { MemoryId, StudyWorkbenchItem } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { StudyWorkbenchPageInjected, StudyWorkbenchPageProps } from '../contract/study-contract.ts'
import { LazyStudyReviewModal } from '../memory-lazy-panels.tsx'
import type { MemoryDueStudyReviewItem } from '../types.ts'
import { StudyConceptDeck } from './StudyConceptDeck.tsx'
import { StudyForgettingOverview } from './StudyForgettingOverview.tsx'
import {
  buildReviewModalTranslator,
  extractFileBasename,
  formatSourceBadge,
  studyItemToDueReviewItem,
  type StudyDeckTab,
} from './study-helpers.ts'
import { STUDY_PANEL_ID } from './study-locales.ts'
import { useStudyOverview } from './useStudyOverview.ts'
import css from './StudyWorkbench.module.css'

export { STUDY_PANEL_ID }
export type { StudyWorkbenchPageInjected, StudyWorkbenchPageProps }

const TOAST_DURATION_MS = 3_500

function compactPromptSnippet(raw: string): string {
  const cleaned = raw.replaceAll(/\s+/gu, ' ').trim()
  const chars = Array.from(cleaned)
  return chars.length <= 72 ? cleaned : `${chars.slice(0, 70).join('')}…`
}

/**
 * Render Avenlo's dedicated Personalized Learning & Spaced-Review Workbench.
 * @param props - Locale binder and owner-authenticated study RPC callbacks.
 * @returns Full-page workspace across unavailable, loading, error, empty, and ready states.
 */
export function StudyWorkbenchPage({
  t,
  available: availableProp,
  getAvailable,
  subscribeAvailable,
  loadOverview,
  recordReview,
  enqueueEscapeHatch,
  forgetCard,
  openKnowledgeSource,
  openMemoryBook,
  openGraphFile,
  startStudyPrompt,
  triggerVoiceTeachBack,
  subscribeChanges,
}: StudyWorkbenchPageProps): React.JSX.Element {
  const formIdPrefix = useId()
  const [activeTab, setActiveTab] = useState<StudyDeckTab>('due')
  const [searchQuery, setSearchQuery] = useState<string>('')
  const [reviewQueue, setReviewQueue] = useState<readonly MemoryDueStudyReviewItem[] | null>(null)
  const [toastMessage, setToastMessage] = useState<string | null>(null)
  const [addCardOpen, setAddCardOpen] = useState<boolean>(false)
  const [newTopic, setNewTopic] = useState<string>('')
  const [newDetail, setNewDetail] = useState<string>('')
  const [addingCard, setAddingCard] = useState<boolean>(false)
  const [addCardError, setAddCardError] = useState<string | null>(null)

  const tRef = useRef(t)
  tRef.current = t
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mutationAbortRef = useRef<AbortController | null>(null)
  const mountedRef = useRef<boolean>(true)

  useEffect(() => {
    mountedRef.current = true
    const controller = new AbortController()
    mutationAbortRef.current = controller
    return () => {
      mountedRef.current = false
      controller.abort()
      if (toastTimerRef.current !== null) {
        clearTimeout(toastTimerRef.current)
        toastTimerRef.current = null
      }
    }
  }, [])

  const showToast = useCallback((message: string): void => {
    if (!mountedRef.current) return
    setToastMessage(message)
    if (toastTimerRef.current !== null) {
      clearTimeout(toastTimerRef.current)
    }
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null
      if (mountedRef.current) setToastMessage(null)
    }, TOAST_DURATION_MS)
  }, [])

  const {
    available,
    overview,
    refreshing,
    pendingTimedOut,
    loadFailed,
    loadErrorDetail,
    triggerRefresh,
  } = useStudyOverview({
    tRef,
    available: availableProp,
    getAvailable,
    subscribeAvailable,
    loadOverview,
    subscribeChanges,
  })

  const launchPrompt = useCallback((detail: StudyPromptEventDetail, successToastKey: 'promptStartedToast' | 'voiceFeynmanFallbackToast' = 'promptStartedToast'): void => {
    void Promise.resolve(startStudyPrompt(detail))
      .then((applied) => {
        showToast(applied ? tRef.current(successToastKey) : tRef.current('promptNoSessionToast'))
      })
      .catch((error: unknown) => {
        console.warn('[avenlo-study] failed to launch study prompt:', error)
        showToast(tRef.current('promptNoSessionToast'))
      })
  }, [showToast, startStudyPrompt])

  const handleOpenDueReview = useCallback((): void => {
    if (overview === null || loadFailed) return
    if (overview.dueItems.length === 0) {
      launchPrompt({ prompt: tRef.current('promptQuickPdfOutline'), agentPreset: 'study-scaffold' })
      return
    }
    setReviewQueue(overview.dueItems.map(studyItemToDueReviewItem))
  }, [launchPrompt, loadFailed, overview])

  const handleVoiceFeynman = useCallback((): void => {
    const prompt = tRef.current('promptVoiceFeynman')
    if (triggerVoiceTeachBack === undefined) {
      launchPrompt({ prompt, agentPreset: 'study-socratic' }, 'voiceFeynmanFallbackToast')
      return
    }
    void Promise.resolve(triggerVoiceTeachBack(prompt))
      .then((startedVoice) => {
        if (startedVoice) {
          showToast(tRef.current('voiceFeynmanStartedToast'))
          return
        }
        launchPrompt({ prompt, agentPreset: 'study-socratic' }, 'voiceFeynmanFallbackToast')
      })
      .catch((error: unknown) => {
        console.warn('[avenlo-study] voice teach-back unavailable, falling back to text prompt:', error)
        launchPrompt({ prompt, agentPreset: 'study-socratic' }, 'voiceFeynmanFallbackToast')
      })
  }, [launchPrompt, showToast, triggerVoiceTeachBack])

  const handleQuickCheckItem = useCallback((item: StudyWorkbenchItem): void => {
    setReviewQueue([studyItemToDueReviewItem(item)])
  }, [])

  const handleStartVariantPrompt = useCallback((item: StudyWorkbenchItem): void => {
    launchPrompt({
      prompt: tRef.current('promptVariant', { topic: item.topic, summary: compactPromptSnippet(item.text) }),
      agentPreset: 'study-scaffold',
      conceptId: item.id,
      topic: item.topic,
      ...(item.sourceRef === undefined ? {} : { sourceRef: item.sourceRef }),
    })
  }, [launchPrompt])

  const handleStartFeynmanPrompt = useCallback((item: StudyWorkbenchItem): void => {
    launchPrompt({
      prompt: tRef.current('promptFeynman', { topic: item.topic, summary: compactPromptSnippet(item.text) }),
      agentPreset: 'study-socratic',
      conceptId: item.id,
      topic: item.topic,
      ...(item.sourceRef === undefined ? {} : { sourceRef: item.sourceRef }),
    })
  }, [launchPrompt])

  const handleStartMisconceptionDrill = useCallback((item: StudyWorkbenchItem): void => {
    const tag = item.errorTag?.trim() || tRef.current('misconceptionTagFallback')
    launchPrompt({
      prompt: tRef.current('promptSandboxFalsify', {
        tag,
        topic: item.topic,
        summary: compactPromptSnippet(item.text),
      }),
      agentPreset: 'study-socratic',
      conceptId: item.id,
      topic: item.topic,
      ...(item.sourceRef === undefined ? {} : { sourceRef: item.sourceRef }),
    })
  }, [launchPrompt])

  const handleOpenKnowledgeSource = useCallback((sourceRef: StudySourceRef, fallbackQuery?: string): void => {
    const opened = openKnowledgeSource(sourceRef, fallbackQuery)
    const label = formatSourceBadge(sourceRef, tRef.current)
    showToast(tRef.current(opened ? 'knowledgeOpenedToast' : 'knowledgeUnavailableToast', { label }))
  }, [openKnowledgeSource, showToast])

  const handleOpenMemoryBook = useCallback((query?: string): void => {
    openMemoryBook?.(query)
  }, [openMemoryBook])

  const handleOpenHeaderMemoryBook = useCallback((): void => {
    openMemoryBook?.()
  }, [openMemoryBook])

  const handleOpenGraphFile = useCallback((graphFilePath: string, nodeId?: string): void => {
    const name = extractFileBasename(graphFilePath)
    if (openGraphFile !== undefined) {
      void Promise.resolve(openGraphFile(graphFilePath, nodeId))
        .then((opened) => {
          showToast(opened ? tRef.current('promptStartedToast') : tRef.current('promptNoSessionToast'))
        })
        .catch((error: unknown) => {
          console.warn('[avenlo-study] failed to open graph file:', error)
          showToast(tRef.current('promptNoSessionToast'))
        })
      return
    }
    launchPrompt({
      prompt: tRef.current('promptGraphFollowUp', { name }),
      agentPreset: 'study-scaffold',
      sourceRef: { graphFilePath, ...(nodeId === undefined ? {} : { nodeId }) },
    })
  }, [launchPrompt, openGraphFile, showToast])

  const reviewModalT = useMemo(() => buildReviewModalTranslator(t), [t])

  const handleReviewCompleted = useCallback((): void => {
    showToast(tRef.current('reviewCompletedToast'))
    triggerRefresh()
  }, [showToast, triggerRefresh])

  const handleReviewClose = useCallback((): void => {
    setReviewQueue(null)
  }, [])

  const handleToggleAddCard = useCallback((): void => {
    setAddCardError(null)
    setAddCardOpen(prev => !prev)
  }, [])

  const handleCancelAddCard = useCallback((): void => {
    setAddCardError(null)
    setAddCardOpen(false)
  }, [])

  const handleSubmitAddCard = useCallback((event: React.SyntheticEvent<HTMLFormElement>): void => {
    event.preventDefault()
    if (addingCard) return
    const topic = newTopic.trim()
    const detail = newDetail.trim()
    if (topic.length === 0) return
    const signal = mutationAbortRef.current?.signal ?? new AbortController().signal
    setAddingCard(true)
    setAddCardError(null)
    void enqueueEscapeHatch(
      detail.length > 0 ? { topic, detail } : { topic },
      signal,
    )
      .then((res) => {
        if (!mountedRef.current || signal.aborted) return
        setNewTopic('')
        setNewDetail('')
        setAddCardOpen(false)
        showToast(tRef.current(res.created ? 'addCardCreatedToast' : 'addCardMergedToast'))
        triggerRefresh()
      })
      .catch((error: unknown) => {
        if (!mountedRef.current || signal.aborted) return
        const msg = error instanceof Error && error.message.trim().length > 0
          ? error.message.trim()
          : tRef.current('addCardErrorFallback')
        setAddCardError(msg)
      })
      .finally(() => {
        if (mountedRef.current) setAddingCard(false)
      })
  }, [addingCard, enqueueEscapeHatch, newDetail, newTopic, showToast, triggerRefresh])

  const handleForgetCard = useCallback(async (id: MemoryId): Promise<void> => {
    if (forgetCard === undefined) return
    const signal = mutationAbortRef.current?.signal ?? new AbortController().signal
    try {
      await forgetCard(id, signal)
      if (!mountedRef.current || signal.aborted) return
      showToast(tRef.current('removeCardToast'))
      triggerRefresh()
    } catch (error: unknown) {
      if (!mountedRef.current || signal.aborted) return
      console.warn('[avenlo-study] failed to remove study card:', error)
      showToast(tRef.current('removeCardErrorToast'))
    }
  }, [forgetCard, showToast, triggerRefresh])

  const dueCount = overview?.dueItems.length ?? 0

  const renderBody = (): React.JSX.Element => {
    if (!available) {
      return (
        <section className={css.stateSheet} data-avenlo-study-state="unavailable">
          <h2 className={css.stateTitle}>{t('unavailableTitle')}</h2>
          <p className={css.stateDesc}>{t('unavailableDesc')}</p>
        </section>
      )
    }

    if (overview === null && loadFailed) {
      return (
        <section className={css.stateSheet} role="alert" data-avenlo-study-state="error">
          <h2 className={css.stateTitle}>{t('errorTitle')}</h2>
          <p className={css.stateDesc}>{loadErrorDetail ?? t('errorFallback')}</p>
          <div className={css.stateActions}>
            <Button variant="primary" onClick={triggerRefresh}>{t('retry')}</Button>
          </div>
        </section>
      )
    }

    if (overview === null) {
      return (
        <div className={css.skeletonStack} data-avenlo-study-state="loading">
          {pendingTimedOut ? (
            <section className={css.stateSheet}>
              <h2 className={css.stateTitle}>{t('pendingTimeoutTitle')}</h2>
              <p className={css.stateDesc}>{t('pendingTimeoutDesc')}</p>
              <div className={css.stateActions}>
                <Button variant="primary" onClick={triggerRefresh}>{t('retry')}</Button>
              </div>
            </section>
          ) : (
            <p className={css.skeletonStatus} role="status">{t('loadingTitle')}</p>
          )}
          <div className={css.kpiStrip} aria-hidden="true">
            {[0, 1, 2, 3].map(idx => (
              <div key={idx} className={css.kpiCell}>
                <span className={css.skeletonLabel} />
                <span className={css.skeletonValue} />
                <span className={css.skeletonSub} />
              </div>
            ))}
          </div>
          <div className={css.sheet} aria-hidden="true">
            <span className={css.skeletonLabel} />
            <span className={css.skeletonRow} />
            <span className={css.skeletonRow} />
          </div>
        </div>
      )
    }

    if (overview.counts.totalTracked === 0) {
      const quickStarts = [
        {
          id: 'pdf',
          titleKey: 'emptyCardPdfTitle' as const,
          descKey: 'emptyCardPdfDesc' as const,
          promptKey: 'promptQuickPdfOutline' as const,
          agentPreset: 'study-scaffold' as const,
        },
        {
          id: 'sandbox',
          titleKey: 'emptyCardSandboxTitle' as const,
          descKey: 'emptyCardSandboxDesc' as const,
          promptKey: 'promptQuickSandbox' as const,
          agentPreset: 'study-scaffold' as const,
        },
        {
          id: 'mistake',
          titleKey: 'emptyCardMistakeTitle' as const,
          descKey: 'emptyCardMistakeDesc' as const,
          promptKey: 'promptQuickMistakeReview' as const,
          agentPreset: 'study-socratic' as const,
        },
      ]
      return (
        <section className={css.stateSheet} data-avenlo-study-state="empty">
          <h2 className={css.stateTitle}>{t('emptyTitle')}</h2>
          <p className={css.stateDesc}>{t('emptyDesc')}</p>
          <div className={css.emptyQuickList}>
            {quickStarts.map(item => (
              <button
                key={item.id}
                type="button"
                className={css.emptyQuickRow}
                data-avenlo-study-quickstart={item.id}
                onClick={() => { launchPrompt({ prompt: t(item.promptKey), agentPreset: item.agentPreset }) }}
              >
                <span className={css.emptyQuickTitle}>{t(item.titleKey)}</span>
                <span className={css.emptyQuickDesc}>{t(item.descKey)}</span>
              </button>
            ))}
          </div>
        </section>
      )
    }

    return (
      <>
        {loadFailed && (
          <div className={css.inlineErrorBanner} role="alert">
            <span>{loadErrorDetail ?? t('refreshErrorBanner')}</span>
            <Button variant="outline" onClick={triggerRefresh}>{t('retry')}</Button>
          </div>
        )}

        <StudyForgettingOverview
          counts={overview.counts}
          buckets={overview.buckets}
          t={t}
        />

        <StudyConceptDeck
          t={t}
          overview={overview}
          activeTab={activeTab}
          onTabChange={setActiveTab}
          searchQuery={searchQuery}
          onSearchQueryChange={setSearchQuery}
          onQuickCheckItem={handleQuickCheckItem}
          onStartVariantPrompt={handleStartVariantPrompt}
          onStartFeynmanPrompt={handleStartFeynmanPrompt}
          onStartMisconceptionDrill={handleStartMisconceptionDrill}
          onOpenKnowledgeSource={handleOpenKnowledgeSource}
          {...(openMemoryBook === undefined ? {} : { onOpenMemoryBook: handleOpenMemoryBook })}
          onOpenGraphFile={handleOpenGraphFile}
          {...(forgetCard === undefined ? {} : { onForgetCard: handleForgetCard })}
        />
      </>
    )
  }

  return (
    <div className={css.pageHost} data-avenlo-study-page="">
      <header className={css.header}>
        <div className={css.headerTopRow}>
          <h1 className={css.title}>{t('pageTitle')}</h1>
          <div className={css.headerActions}>
            <Button
              variant="outline"
              disabled={!available}
              onClick={handleToggleAddCard}
              data-avenlo-study-add-card-toggle=""
            >
              {t('addCardBtn')}
            </Button>
            {openMemoryBook !== undefined && (
              <Button
                variant="outline"
                disabled={!available}
                onClick={handleOpenHeaderMemoryBook}
                data-avenlo-study-open-memory=""
              >
                {t('openMemoryBook')}
              </Button>
            )}
            <Button
              variant="outline"
              disabled={!available}
              onClick={handleVoiceFeynman}
              data-avenlo-study-voice-feynman=""
            >
              {t('voiceFeynmanBtn')}
            </Button>
            <Button
              variant={overview === null || loadFailed ? 'outline' : 'primary'}
              disabled={!available || overview === null || loadFailed}
              onClick={handleOpenDueReview}
              data-avenlo-study-primary-cta=""
            >
              {dueCount > 0 ? t('startTodayReview', { count: dueCount }) : t('startLearningAction')}
            </Button>
          </div>
        </div>

        <p className={css.headerSubtitle}>{t('dedicatedSessionSubtitle')}</p>
      </header>

      <main className={css.container} aria-busy={refreshing ? 'true' : undefined}>
        {addCardOpen && (
          <section className={css.sheet} aria-labelledby={`${formIdPrefix}-add-heading`} data-avenlo-study-add-card-form="">
            <h2 id={`${formIdPrefix}-add-heading`} className={css.sectionHeading}>{t('addCardHeading')}</h2>
            <form
              className={css.addCardForm}
              onSubmit={handleSubmitAddCard}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault()
                  handleCancelAddCard()
                }
              }}
            >
              <label className={css.formField} htmlFor={`${formIdPrefix}-topic`}>
                <span className={css.formLabel}>{t('addCardTopicLabel')}</span>
                <input
                  id={`${formIdPrefix}-topic`}
                  type="text"
                  required
                  maxLength={CLIENT_STUDY_FIELD_LIMITS.topicMaxChars}
                  className={css.formInput}
                  placeholder={t('addCardTopicPlaceholder')}
                  value={newTopic}
                  onChange={(event) => { setNewTopic(event.currentTarget.value) }}
                  data-avenlo-study-add-topic=""
                />
              </label>
              <label className={css.formField} htmlFor={`${formIdPrefix}-detail`}>
                <span className={css.formLabel}>{t('addCardDetailLabel')}</span>
                <textarea
                  id={`${formIdPrefix}-detail`}
                  rows={2}
                  maxLength={CLIENT_STUDY_FIELD_LIMITS.detailMaxChars}
                  className={css.formTextarea}
                  placeholder={t('addCardDetailPlaceholder')}
                  value={newDetail}
                  onChange={(event) => { setNewDetail(event.currentTarget.value) }}
                  data-avenlo-study-add-detail=""
                />
              </label>
              {addCardError !== null && (
                <p className={css.formError} role="alert" data-avenlo-study-add-error="">{addCardError}</p>
              )}
              <div className={css.formActions}>
                <Button type="button" variant="ghost" disabled={addingCard} onClick={handleCancelAddCard}>
                  {t('addCardCancel')}
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  disabled={addingCard || newTopic.trim().length === 0}
                  aria-busy={addingCard || undefined}
                  data-avenlo-study-add-submit=""
                >
                  {addingCard ? t('addCardSubmitting') : t('addCardSubmit')}
                </Button>
              </div>
            </form>
          </section>
        )}
        {renderBody()}
      </main>

      {reviewQueue !== null && (
        <LazyStudyReviewModal
          open
          t={reviewModalT}
          items={reviewQueue}
          onRate={recordReview}
          onCompleted={handleReviewCompleted}
          onClose={handleReviewClose}
        />
      )}

      {toastMessage !== null && (
        <div className={css.toast} role="status" aria-live="polite" data-avenlo-study-toast="">
          {toastMessage}
        </div>
      )}
    </div>
  )
}
