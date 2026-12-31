/**
 * Misconception book grouping recurring mistakes and misconception notes by `errorTag`,
 * with source anchors and 1-click falsification sandbox / variant drill triggers.
 */
import type React from 'react'
import { useMemo } from 'react'
import type { StudyWorkbenchItem } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { StudySourceRef } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { StudySourceAnchorButton } from '../StudySourceAnchorButton.tsx'
import {
  formatRetentionPercent,
  formatSourceBadge,
  hasKnowledgeAnchor,
  matchesStudySearch,
  resolveRetentionBand,
  retentionBandKey,
  studyKindKey,
} from './study-helpers.ts'
import type { StudyWorkbenchTranslate } from './study-locales.ts'
import css from './StudyWorkbench.module.css'

/** Props accepted by {@link StudyMisconceptionBook}. */
export interface StudyMisconceptionBookProps {
  readonly t: StudyWorkbenchTranslate
  readonly items: readonly StudyWorkbenchItem[]
  readonly searchQuery: string
  readonly onClearSearch: () => void
  readonly onQuickCheckItem: (item: StudyWorkbenchItem) => void
  readonly onStartMisconceptionDrill: (item: StudyWorkbenchItem) => void
  readonly onOpenKnowledgeSource: (sourceRef: StudySourceRef, fallbackQuery?: string) => void
  readonly onOpenMemoryBook?: (query?: string) => void
}

interface MisconceptionGroup {
  readonly tag: string
  readonly items: readonly StudyWorkbenchItem[]
}

/**
 * Render the grouped Misconception Book view inside the Study Workbench.
 * @param props - Misconception items, active filter text, and item action handlers.
 * @returns Grouped hairline misconception list or calm empty state.
 */
export function StudyMisconceptionBook({
  t,
  items,
  searchQuery,
  onClearSearch,
  onQuickCheckItem,
  onStartMisconceptionDrill,
  onOpenKnowledgeSource,
  onOpenMemoryBook,
}: StudyMisconceptionBookProps): React.JSX.Element {
  const filtered = useMemo(
    () => items.filter(item => matchesStudySearch(item, searchQuery)),
    [items, searchQuery],
  )

  const groups = useMemo<readonly MisconceptionGroup[]>(() => {
    const byTag = new Map<string, StudyWorkbenchItem[]>()
    const fallbackTag = t('misconceptionTagFallback')
    for (const item of filtered) {
      const rawTag = item.errorTag?.trim() ?? ''
      const key = rawTag.length > 0 ? rawTag : fallbackTag
      const bucket = byTag.get(key)
      if (bucket === undefined) byTag.set(key, [item])
      else bucket.push(item)
    }
    return [...byTag.entries()].map(([tag, grouped]) => ({ tag, items: grouped }))
  }, [filtered, t])

  if (items.length === 0) {
    return (
      <div className={css.inlineEmpty} data-avenlo-study-misconceptions-empty="">
        <p className={css.inlineEmptyTitle}>{t('misconceptionsEmptyTitle')}</p>
        <p className={css.inlineEmptyDesc}>{t('misconceptionsEmptyDesc')}</p>
      </div>
    )
  }

  if (filtered.length === 0) {
    return (
      <div className={css.inlineEmpty}>
        <p className={css.inlineEmptyDesc}>{t('filterEmpty', { query: searchQuery.trim() })}</p>
        <button type="button" className={css.inlineTextLink} onClick={onClearSearch}>
          {t('searchClear')}
        </button>
      </div>
    )
  }

  return (
    <div className={css.misconceptionBook} data-avenlo-study-misconceptions="">
      <p className={css.sectionSubcopy}>{t('misconceptionsSub')}</p>
      <div className={css.misconceptionGroups}>
        {groups.map(group => (
          <section key={group.tag} className={css.misconceptionGroup}>
            <header className={css.misconceptionGroupHead}>
              <h3 className={css.misconceptionTagHeading}>{group.tag}</h3>
              <span className={css.sectionMeta}>
                {t('bucketCountUnit', { count: group.items.length })}
              </span>
            </header>

            <ul className={css.deckList}>
              {group.items.map((item) => {
                const band = resolveRetentionBand(item)
                const percent = formatRetentionPercent(item.retrievability)
                const sourceText = hasKnowledgeAnchor(item.sourceRef)
                  ? formatSourceBadge(item.sourceRef, t)
                  : undefined
                return (
                  <li key={item.id} className={css.deckRow} data-avenlo-study-misconception-row={item.id}>
                    <div className={css.deckRowMain}>
                      <div className={css.deckRowTop}>
                        <span className={css.topicName}>{item.topic}</span>
                        <span className={css.kindInline}>{t(studyKindKey(item.kind))}</span>
                        <span className={css.masteryBadge} data-band={band}>
                          {t(retentionBandKey(band))}
                        </span>
                        <span className={css.retentionInline}>
                          {t('retentionReadout', { percent })}
                        </span>
                      </div>

                      <p className={css.conceptSummary}>{item.text}</p>

                      <div className={css.metaChipsRow}>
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
                        onClick={() => { onStartMisconceptionDrill(item) }}
                      >
                        {t('actionSandboxFalsify')}
                      </button>
                      <button
                        type="button"
                        className={css.actionBtn}
                        onClick={() => { onQuickCheckItem(item) }}
                      >
                        {t('actionQuickCheck')}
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
                    </div>
                  </li>
                )
              })}
            </ul>
          </section>
        ))}
      </div>
    </div>
  )
}
