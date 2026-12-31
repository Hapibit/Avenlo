/**
 * Segmented concept deck (`Due today` / `All concepts` / `By topic` / `Misconceptions`)
 * with inline search, source trace links, and active-recall / variant / Feynman actions.
 */
import type React from 'react'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { MemoryId, StudyWorkbenchItem, StudyWorkbenchOverview } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { StudySourceRef } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { StudyMisconceptionBook } from './StudyMisconceptionBook.tsx'
import { StudySourceAnchorButton } from '../StudySourceAnchorButton.tsx'
import {
  extractFileBasename,
  formatNextReviewCountdown,
  formatRetentionPercent,
  formatSourceBadge,
  hasKnowledgeAnchor,
  matchesStudySearch,
  resolveRetentionBand,
  retentionBandKey,
  studyKindKey,
  type StudyDeckTab,
} from './study-helpers.ts'
import type { StudyWorkbenchKey, StudyWorkbenchTranslate } from './study-locales.ts'
import css from './StudyWorkbench.module.css'

/** Props accepted by {@link StudyConceptDeck}. */
export interface StudyConceptDeckProps {
  readonly t: StudyWorkbenchTranslate
  readonly overview: StudyWorkbenchOverview
  readonly activeTab: StudyDeckTab
  readonly onTabChange: (tab: StudyDeckTab) => void
  readonly searchQuery: string
  readonly onSearchQueryChange: (next: string) => void
  readonly onQuickCheckItem: (item: StudyWorkbenchItem) => void
  readonly onStartVariantPrompt: (item: StudyWorkbenchItem) => void
  readonly onStartFeynmanPrompt: (item: StudyWorkbenchItem) => void
  readonly onStartMisconceptionDrill: (item: StudyWorkbenchItem) => void
  readonly onOpenKnowledgeSource: (sourceRef: StudySourceRef, fallbackQuery?: string) => void
  readonly onOpenMemoryBook?: (query?: string) => void
  readonly onOpenGraphFile?: (graphFilePath: string, nodeId?: string) => void
  readonly onForgetCard?: (id: MemoryId) => void | Promise<void>
}

interface DeckTabOption {
  readonly id: StudyDeckTab
  readonly labelKey: StudyWorkbenchKey
  readonly count: number
}

function classifyTopicBand(
  dueCount: number,
  avgPercent: number,
  masteredCount: number,
  total: number,
): 'critical' | 'fading' | 'consolidating' | 'strong' {
  if (dueCount > 0 || avgPercent < 70) return 'critical'
  if (avgPercent < 85) return 'fading'
  if (masteredCount >= total) return 'strong'
  return 'consolidating'
}

/**
 * Render the filterable study concept list, topic breakdown, and misconception book tabs.
 * @param props - Study overview payload, tab/search state, and row actions.
 * @returns Hairline deck sheet with accessible tablist and rows.
 */
export function StudyConceptDeck({
  t,
  overview,
  activeTab,
  onTabChange,
  searchQuery,
  onSearchQueryChange,
  onQuickCheckItem,
  onStartVariantPrompt,
  onStartFeynmanPrompt,
  onStartMisconceptionDrill,
  onOpenKnowledgeSource,
  onOpenMemoryBook,
  onOpenGraphFile,
  onForgetCard,
}: StudyConceptDeckProps): React.JSX.Element {
  const idPrefix = useId()
  const panelId = `${idPrefix}-panel`
  const [confirmRemoveId, setConfirmRemoveId] = useState<MemoryId | null>(null)
  const [removingId, setRemovingId] = useState<MemoryId | null>(null)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const handleConfirmRemove = useCallback((id: MemoryId): void => {
    if (onForgetCard === undefined || removingId === id) return
    setRemovingId(id)
    void Promise.resolve(onForgetCard(id)).finally(() => {
      if (!mountedRef.current) return
      setRemovingId(prev => (prev === id ? null : prev))
      setConfirmRemoveId(prev => (prev === id ? null : prev))
    })
  }, [onForgetCard, removingId])
  const tabs: readonly DeckTabOption[] = useMemo(() => [
    { id: 'due', labelKey: 'tabDue', count: overview.dueItems.length },
    { id: 'all', labelKey: 'tabAll', count: overview.allItems.length },
    { id: 'topics', labelKey: 'tabTopics', count: overview.topics.length },
    { id: 'misconceptions', labelKey: 'tabMisconceptions', count: overview.misconceptions.length },
  ], [overview.allItems.length, overview.dueItems.length, overview.misconceptions.length, overview.topics.length])

  const handleTabKeyDown = useCallback((index: number, event: React.KeyboardEvent<HTMLButtonElement>): void => {
    let nextIndex: number | null = null
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = tabs.length - 1
    if (nextIndex === null) return
    const nextTab = tabs[nextIndex]
    if (nextTab === undefined) return
    event.preventDefault()
    onTabChange(nextTab.id)
    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[nextIndex]?.focus()
  }, [onTabChange, tabs])

  const clearSearch = useCallback((): void => {
    onSearchQueryChange('')
  }, [onSearchQueryChange])

  const trimmedQuery = searchQuery.trim()
  const activeItems = activeTab === 'due' ? overview.dueItems : overview.allItems

  const filteredItems = useMemo(
    () => activeItems.filter(item => matchesStudySearch(item, searchQuery)),
    [activeItems, searchQuery],
  )

  const filteredTopics = useMemo(() => {
    const normalized = trimmedQuery.normalize('NFKC').toLocaleLowerCase()
    if (normalized.length === 0) return overview.topics
    return overview.topics.filter(topic => (
      topic.topic.normalize('NFKC').toLocaleLowerCase().includes(normalized)
    ))
  }, [overview.topics, trimmedQuery])

  const handleInspectTopic = useCallback((topicName: string): void => {
    onSearchQueryChange(topicName)
    onTabChange('all')
  }, [onSearchQueryChange, onTabChange])

  const renderConceptRows = (): React.JSX.Element => {
    if (activeTab === 'due' && overview.dueItems.length === 0 && trimmedQuery.length === 0) {
      return (
        <div className={css.inlineEmpty} data-avenlo-study-due-empty="">
          <p className={css.inlineEmptyTitle}>{t('dueEmptyTitle')}</p>
          <p className={css.inlineEmptyDesc}>{t('dueEmptyDesc')}</p>
        </div>
      )
    }

    if (filteredItems.length === 0) {
      return (
        <div className={css.inlineEmpty}>
          <p className={css.inlineEmptyDesc}>{t('filterEmpty', { query: trimmedQuery })}</p>
          {trimmedQuery.length > 0 && (
            <button type="button" className={css.inlineTextLink} onClick={clearSearch}>
              {t('searchClear')}
            </button>
          )}
        </div>
      )
    }

    return (
      <ul className={css.deckList} data-avenlo-study-deck-list={activeTab}>
        {filteredItems.map((item) => {
          const band = resolveRetentionBand(item)
          const retentionPercent = formatRetentionPercent(item.retrievability)
          const countdown = formatNextReviewCountdown(item.nextReviewAt, t)
          const sourceText = hasKnowledgeAnchor(item.sourceRef)
            ? formatSourceBadge(item.sourceRef, t)
            : undefined
          const graphPath = item.sourceRef?.graphFilePath?.trim() ?? ''
          const graphName = graphPath.length > 0 ? extractFileBasename(graphPath) : ''

          return (
            <li key={item.id} className={css.deckRow} data-avenlo-study-item={item.id}>
              <div className={css.deckRowMain}>
                <div className={css.deckRowTop}>
                  <span className={css.topicName}>{item.topic}</span>
                  <span className={css.kindInline}>{t(studyKindKey(item.kind))}</span>
                  <span className={css.masteryBadge} data-band={band}>
                    {t(retentionBandKey(band))}
                  </span>
                  <span className={css.retentionInline}>
                    {t('retentionReadout', { percent: retentionPercent })}
                  </span>
                </div>

                <p className={css.conceptSummary}>{item.text}</p>

                <div className={css.metaChipsRow}>
                  <span className={css.countdownInline} data-urgent={band === 'critical' ? 'true' : undefined}>
                    {countdown}
                  </span>

                  {item.errorTag !== undefined && item.errorTag.trim().length > 0 && (
                    <span className={css.errorTagPill}>{item.errorTag}</span>
                  )}

                  {sourceText !== undefined && item.sourceRef !== undefined && (
                    <StudySourceAnchorButton
                      sourceRef={item.sourceRef}
                      label={sourceText}
                      ariaLabel={t('sourceOpenAria', { label: sourceText })}
                      className={css.sourceLinkBtn}
                      fallbackQuery={item.topic}
                      onOpen={onOpenKnowledgeSource}
                    />
                  )}

                  {graphPath.length > 0 && onOpenGraphFile !== undefined && (
                    <button
                      type="button"
                      className={css.sourceLinkBtn}
                      data-avenlo-study-graph-source=""
                      aria-label={t('sourceGraphOpenAria', { name: graphName })}
                      onClick={() => { onOpenGraphFile(graphPath, item.sourceRef?.nodeId) }}
                    >
                      {t('sourceGraphBadge', { name: graphName })}
                    </button>
                  )}

                  <span className={css.mutedInline}>
                    {t('repsMeta', { count: item.reps })}
                  </span>
                  {item.lapses > 0 && (
                    <span className={css.mutedInline}>
                      {t('lapsesMeta', { count: item.lapses })}
                    </span>
                  )}
                </div>
              </div>

              <div className={css.deckRowActions}>
                <button
                  type="button"
                  className={css.actionBtnPrimary}
                  onClick={() => { onQuickCheckItem(item) }}
                >
                  {t('actionQuickCheck')}
                </button>
                <button
                  type="button"
                  className={css.actionBtn}
                  onClick={() => { onStartVariantPrompt(item) }}
                >
                  {t('actionVariantPractice')}
                </button>
                <button
                  type="button"
                  className={css.actionBtn}
                  onClick={() => { onStartFeynmanPrompt(item) }}
                >
                  {t('actionFeynmanTeachBack')}
                </button>
                {onOpenMemoryBook !== undefined && (
                  <button
                    type="button"
                    className={css.inlineTextLink}
                    data-avenlo-study-card-memory=""
                    aria-label={t('openMemoryBookCardAria', { topic: item.topic })}
                    onClick={() => { onOpenMemoryBook(item.topic) }}
                  >
                    {t('openMemoryBookCard')}
                  </button>
                )}
                {onForgetCard !== undefined && (
                  confirmRemoveId === item.id ? (
                    <span className={css.inlineConfirmGroup}>
                      <button
                        type="button"
                        className={css.dangerTextLink}
                        disabled={removingId === item.id}
                        data-avenlo-study-card-remove-confirm=""
                        onClick={() => { handleConfirmRemove(item.id) }}
                      >
                        {t('actionRemoveCardConfirm')}
                      </button>
                      <button
                        type="button"
                        className={css.inlineTextLink}
                        disabled={removingId === item.id}
                        data-avenlo-study-card-remove-cancel=""
                        onClick={() => { setConfirmRemoveId(null) }}
                      >
                        {t('actionRemoveCardCancel')}
                      </button>
                    </span>
                  ) : (
                    <button
                      type="button"
                      className={css.dangerTextLink}
                      data-avenlo-study-card-remove=""
                      aria-label={t('actionRemoveCardAria', { topic: item.topic })}
                      onClick={() => { setConfirmRemoveId(item.id) }}
                    >
                      {t('actionRemoveCard')}
                    </button>
                  )
                )}
              </div>
            </li>
          )
        })}
      </ul>
    )
  }

  const renderTopicsList = (): React.JSX.Element => {
    if (overview.topics.length === 0) {
      return (
        <div className={css.inlineEmpty}>
          <p className={css.inlineEmptyDesc}>{t('topicsEmpty')}</p>
        </div>
      )
    }
    if (filteredTopics.length === 0) {
      return (
        <div className={css.inlineEmpty}>
          <p className={css.inlineEmptyDesc}>{t('filterEmpty', { query: trimmedQuery })}</p>
          <button type="button" className={css.inlineTextLink} onClick={clearSearch}>
            {t('searchClear')}
          </button>
        </div>
      )
    }
    return (
      <ul className={css.deckList} data-avenlo-study-topics="">
        {filteredTopics.map((topic) => {
          const avgPercent = formatRetentionPercent(topic.avgRetrievability)
          const band = classifyTopicBand(topic.dueCount, avgPercent, topic.masteredCount, topic.total)
          return (
            <li key={topic.topic} className={css.topicRow}>
              <div className={css.topicRowInfo}>
                <div className={css.deckRowTop}>
                  <span className={css.topicName}>{topic.topic}</span>
                  <span className={css.mutedInline}>
                    {t('topicDueMeta', { due: topic.dueCount, total: topic.total })}
                  </span>
                </div>
                <div className={css.topicMetaLine}>
                  <span className={css.mutedInline}>
                    {t('topicWeakMeta', { weak: topic.weakCount, mastered: topic.masteredCount })}
                  </span>
                  <span className={css.mutedInline}>
                    {t('topicAvgRetention', { percent: avgPercent })}
                  </span>
                </div>
                <div className={css.topicMeterTrack} aria-hidden="true">
                  <span
                    className={css.topicMeterFill}
                    data-band={band}
                    style={{ width: `${avgPercent}%` }}
                  />
                </div>
              </div>
              <button
                type="button"
                className={css.actionBtn}
                onClick={() => { handleInspectTopic(topic.topic) }}
              >
                {t('topicInspectAction')}
              </button>
            </li>
          )
        })}
      </ul>
    )
  }

  const renderActivePanel = (): React.JSX.Element => {
    if (activeTab === 'misconceptions') {
      return (
        <StudyMisconceptionBook
          t={t}
          items={overview.misconceptions}
          searchQuery={searchQuery}
          onClearSearch={clearSearch}
          onQuickCheckItem={onQuickCheckItem}
          onStartMisconceptionDrill={onStartMisconceptionDrill}
          onOpenKnowledgeSource={onOpenKnowledgeSource}
          {...(onOpenMemoryBook === undefined ? {} : { onOpenMemoryBook })}
        />
      )
    }
    if (activeTab === 'topics') return renderTopicsList()
    return renderConceptRows()
  }

  return (
    <section
      className={css.sheet}
      aria-label={t('deckRegionLabel')}
      data-avenlo-study-deck=""
    >
      <div className={css.deckToolbar}>
        <div className={css.segmentedTabs} role="tablist" aria-label={t('deckRegionLabel')}>
          {tabs.map((tab, index) => (
            <button
              key={tab.id}
              id={`${idPrefix}-tab-${tab.id}`}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              aria-controls={panelId}
              tabIndex={activeTab === tab.id ? 0 : -1}
              className={css.segmentedTab}
              data-tab={tab.id}
              onClick={() => { onTabChange(tab.id) }}
              onKeyDown={(event) => { handleTabKeyDown(index, event) }}
            >
              <span>{t(tab.labelKey)}</span>
              <span className={css.tabCount}>{tab.count}</span>
            </button>
          ))}
        </div>

        <div className={css.searchWrap}>
          <input
            type="search"
            className={css.searchInput}
            data-has-value={trimmedQuery.length > 0 ? 'true' : undefined}
            value={searchQuery}
            aria-label={t('searchPlaceholder')}
            placeholder={t('searchPlaceholder')}
            onChange={(event) => { onSearchQueryChange(event.currentTarget.value) }}
          />
          {trimmedQuery.length > 0 && (
            <button
              type="button"
              className={`${css.inlineTextLink} ${css.searchClearBtn}`}
              onClick={clearSearch}
            >
              {t('searchClear')}
            </button>
          )}
        </div>
      </div>

      <div
        id={panelId}
        role="tabpanel"
        aria-labelledby={`${idPrefix}-tab-${activeTab}`}
      >
        {renderActivePanel()}
      </div>
    </section>
  )
}
