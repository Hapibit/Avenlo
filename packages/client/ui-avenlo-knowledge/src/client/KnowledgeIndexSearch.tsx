/** Test retrieval against an existing workspace index with optional path prefix and file-format filters. */
import { Fragment, useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  KnowledgeFileFormat,
  KnowledgeSearchFilter,
  KnowledgeSearchHit,
  KnowledgeSearchResponse,
} from '@deepseek-ai/dsh-avenlo-knowledge/types'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import css from './KnowledgeEntry.module.css'
import { formatKnowledgeError, isKnowledgeImeComposing, type KnowledgeUiKey, type NS } from './locales.ts'
import { KnowledgeCitations, type PrefillKnowledgeDraft, type RenderKnowledgeOriginal } from './KnowledgeCitations.tsx'
import { verifiedPdfCitations } from './knowledge-citation.ts'
import {
  formatRelevanceBadge,
  formatSearchHitCitation,
  recordRecentSearchQuery,
  tokenizeSearchHighlight,
} from './search-highlight.ts'

const COPY_RECEIPT_MS = 2000

const RETRIEVAL_MODE_LABEL: Record<NonNullable<KnowledgeSearchResponse['retrievalMode']>, KnowledgeUiKey> = {
  lexical: 'searchModeLexical',
  vector: 'searchModeVector',
  hybrid: 'searchModeHybrid',
}

function formatLocaleKey(format: KnowledgeFileFormat): KnowledgeUiKey {
  switch (format) {
    case 'pdf': return 'searchFormatPdf'
    case 'docx': return 'searchFormatDocx'
    case 'pptx': return 'searchFormatPptx'
    case 'xlsx': return 'searchFormatXlsx'
    case 'csv': return 'searchFormatCsv'
    case 'tsv': return 'searchFormatTsv'
    case 'text': return 'searchFormatText'
  }
}

const FILE_FORMAT_OPTIONS: readonly KnowledgeFileFormat[] = [
  'pdf',
  'docx',
  'pptx',
  'xlsx',
  'csv',
  'tsv',
  'text',
]

function citation(hit: KnowledgeSearchHit, t: PropsLocale<typeof NS>['t']): string {
  const location = [hit.section]
  if (hit.page !== undefined) location.push(t('resultPage', {
    page: hit.endPage !== undefined && hit.endPage > hit.page ? `${hit.page}–${hit.endPage}` : hit.page,
  }))
  if (hit.startLine !== undefined) {
    const range = hit.endLine === undefined || hit.endLine === hit.startLine
      ? String(hit.startLine)
      : `${hit.startLine}–${hit.endLine}`
    location.push(t('resultLines', { range }))
  }
  if (hit.source !== undefined && location.filter(Boolean).length === 0) location.push(t('ragflowCitation', { id: hit.source.chunkId }))
  return location.filter(Boolean).join(' · ')
}

/**
 * Search the currently selected index with optional path-prefix and format filters, aborting active requests on edit.
 * @param props - Target identity, search operation, filter visibility flags, and localized translator.
 * @returns Search form with filter controls, retrieval/rerank diagnostics, and cited index matches.
 */
export function KnowledgeIndexSearch({
  targetId,
  citationWorkspaceId,
  targetLibraryId,
  sessionId,
  search,
  t,
  inline = false,
  compactFilters = false,
  hidePathPrefix = false,
  renderOriginal,
  prefillDraft,
  onAskCurrentPage,
}: {
  readonly targetId: string
  readonly citationWorkspaceId?: string
  readonly targetLibraryId?: string
  readonly sessionId?: string
  readonly search: (
    id: string,
    query: string,
    signal: AbortSignal,
    filter?: KnowledgeSearchFilter,
  ) => Promise<KnowledgeSearchResponse>
  readonly t: PropsLocale<typeof NS>['t']
  readonly inline?: boolean
  readonly compactFilters?: boolean
  readonly hidePathPrefix?: boolean
  readonly renderOriginal?: RenderKnowledgeOriginal
  readonly prefillDraft?: PrefillKnowledgeDraft
  readonly onAskCurrentPage?: (prompt: string) => void | Promise<void>
}): React.JSX.Element {
  const [query, setQuery] = useState('')
  const [activeQuery, setActiveQuery] = useState('')
  const [recentQueries, setRecentQueries] = useState<readonly string[]>([])
  const [pathPrefix, setPathPrefix] = useState('')
  const [selectedFormats, setSelectedFormats] = useState<readonly KnowledgeFileFormat[]>([])
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<KnowledgeSearchResponse | null>(null)
  const [showAllHits, setShowAllHits] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  const [copiedHitKey, setCopiedHitKey] = useState<string | null>(null)
  const [copyFailedHitKey, setCopyFailedHitKey] = useState<string | null>(null)
  const request = useRef<AbortController | undefined>(undefined)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)

  const clearCopyFeedback = (): void => {
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current)
      copyTimerRef.current = null
    }
    setCopiedHitKey(null)
    setCopyFailedHitKey(null)
  }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      request.current?.abort()
      request.current = undefined
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [])

  const resetActiveRequest = (): void => {
    request.current?.abort()
    request.current = undefined
    clearCopyFeedback()
    setBusy(false)
    setResult(null)
    setShowAllHits(false)
    setFailed(null)
  }

  const runSearch = async (overrideQuery?: string): Promise<void> => {
    const text = (overrideQuery ?? query).trim()
    if (text === '') return
    if (overrideQuery !== undefined) {
      request.current?.abort()
      request.current = undefined
    } else if (request.current !== undefined) {
      return
    }
    const controller = new AbortController()
    request.current = controller
    clearCopyFeedback()
    setActiveQuery(text)
    setRecentQueries(prev => recordRecentSearchQuery(prev, text))
    setBusy(true)
    setResult(null)
    setShowAllHits(false)
    setFailed(null)
    const trimmedPrefix = hidePathPrefix ? '' : pathPrefix.trim()
    const filter: KnowledgeSearchFilter | undefined =
      trimmedPrefix !== '' || selectedFormats.length > 0
        ? {
          ...(trimmedPrefix !== '' ? { pathPrefix: trimmedPrefix } : {}),
          ...(selectedFormats.length > 0 ? { formats: selectedFormats } : {}),
        }
        : undefined
    try {
      const matches = filter === undefined
        ? await search(targetId, text, controller.signal)
        : await search(targetId, text, controller.signal, filter)
      if (!controller.signal.aborted) setResult(matches)
    } catch (error) {
      if (!controller.signal.aborted) setFailed(formatKnowledgeError(error, t))
    } finally {
      if (request.current === controller) {
        request.current = undefined
        setBusy(false)
      }
    }
  }

  const handleCopyCitation = async (
    hitKey: string,
    hit: KnowledgeSearchHit,
    locationText: string,
  ): Promise<void> => {
    const citationText = formatSearchHitCitation(hit, locationText)
    let copiedOk = false
    try {
      const clipboard: Partial<Clipboard> | undefined = typeof navigator === 'undefined' ? undefined : navigator.clipboard
      if (typeof clipboard?.writeText === 'function') {
        await clipboard.writeText(citationText)
        copiedOk = true
      }
    } catch {
      copiedOk = false
    }
    if (!mountedRef.current) return
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current)
      copyTimerRef.current = null
    }
    if (copiedOk) {
      setCopyFailedHitKey(null)
      setCopiedHitKey(hitKey)
    } else {
      setCopiedHitKey(null)
      setCopyFailedHitKey(hitKey)
    }
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null
      if (!mountedRef.current) return
      setCopiedHitKey(prev => (prev === hitKey ? null : prev))
      setCopyFailedHitKey(prev => (prev === hitKey ? null : prev))
    }, COPY_RECEIPT_MS)
  }

  const filterFields = (
    <>
      {!hidePathPrefix && (
        <label className={css.searchLabel}>{t('searchPathPrefix')}
          <input
            className={css.searchInput}
            type="text"
            maxLength={256}
            placeholder={t('searchPathPrefixPlaceholder')}
            value={pathPrefix}
            onChange={(event) => {
              resetActiveRequest()
              setPathPrefix(event.currentTarget.value)
            }}
            onKeyDown={(event) => {
              if (isKnowledgeImeComposing(event)) {
                if (event.key === 'Enter' || event.key === 'Escape') {
                  event.preventDefault()
                  event.stopPropagation()
                }
                return
              }
              if (event.key === 'Escape' && pathPrefix !== '') {
                event.preventDefault()
                event.stopPropagation()
                resetActiveRequest()
                setPathPrefix('')
              }
            }}
          />
        </label>
      )}
      <fieldset className={css.formatFilter}>
        <legend className={css.formatLegend}>{t('searchFormatsLabel')}</legend>
        <div className={css.formatOptions}>
          {FILE_FORMAT_OPTIONS.map(format => (
            <label key={format} className={css.formatOption}>
              <input
                type="checkbox"
                checked={selectedFormats.includes(format)}
                onChange={(event) => {
                  resetActiveRequest()
                  const checked = event.currentTarget.checked
                  setSelectedFormats(prev => (checked ? [...prev, format] : prev.filter(item => item !== format)))
                }}
              />
              <span>{t(formatLocaleKey(format))}</span>
            </label>
          ))}
        </div>
      </fieldset>
    </>
  )

  return (
    <section className={inline ? css.inlineSearch : css.ocrSection} aria-label={inline ? undefined : t('searchIndex')}>
      <form className={css.searchForm} onSubmit={(event) => { event.preventDefault(); void runSearch() }}>
        <label className={css.searchLabel}>{t('searchQuery')}
          <input
            className={css.searchInput}
            type="search"
            maxLength={256}
            placeholder={t('searchQuery')}
            value={query}
            onChange={(event) => {
              resetActiveRequest()
              setQuery(event.currentTarget.value)
            }}
            onKeyDown={(event) => {
              if (isKnowledgeImeComposing(event)) {
                if (event.key === 'Enter' || event.key === 'Escape') {
                  event.preventDefault()
                  event.stopPropagation()
                }
                return
              }
              if (event.key === 'Escape') {
                if (query !== '' || busy) {
                  event.preventDefault()
                  event.stopPropagation()
                  resetActiveRequest()
                  setQuery('')
                } else if (inline) {
                  event.preventDefault()
                  event.stopPropagation()
                  event.currentTarget.blur()
                }
              }
            }}
          />
        </label>
        {compactFilters ? (
          <details className={css.compactFilters}>
            <summary className={css.compactFiltersSummary}>{t('searchFilterToggle')}</summary>
            <div className={css.compactFiltersBody}>{filterFields}</div>
          </details>
        ) : filterFields}
        <div className={css.searchActions}>
          <Button type="submit" variant="outline" size="sm" disabled={busy || query.trim() === ''}>
            {busy ? t('searchingIndex') : t('searchIndex')}
          </Button>
        </div>
      </form>
      {recentQueries.length > 0 && (
        <div
          className={css.recentQueriesRow}
          role="group"
          aria-label={t('searchRecentQueriesLabel')}
          data-avenlo-kb-recent-queries=""
        >
          <span className={css.recentQueriesLabel}>{t('searchRecentQueriesLabel')}</span>
          <div className={css.recentQueryPills}>
            {recentQueries.map(item => (
              <button
                key={item}
                type="button"
                className={css.recentQueryPill}
                aria-label={t('searchRecentQueryAria', { query: item })}
                title={item}
                data-avenlo-kb-recent-query={item}
                onClick={() => {
                  setQuery(item)
                  void runSearch(item)
                }}
              >
                {item}
              </button>
            ))}
          </div>
        </div>
      )}
      {failed !== null && (
        <div className={css.errorBanner}>
          <p role="alert" className={css.error}>{failed}</p>
          <Button type="button" variant="ghost" size="sm" onClick={() => { setFailed(null) }}>
            {t('dismissError')}
          </Button>
        </div>
      )}
      {result?.bailianEmbeddingFailed === true && <p role="alert" className={css.error}>{t('embeddingBailianFailed')}</p>}
      {result?.retrievalMode !== undefined && (
        <p className={css.notice}>{t(RETRIEVAL_MODE_LABEL[result.retrievalMode])}</p>
      )}
      {result?.reranked === true && (
        <p className={css.notice}>{t('searchReranked')}</p>
      )}
      {result?.rerankDegraded === true && (
        <p className={css.notice}>{t('searchRerankDegraded')}</p>
      )}
      {result !== null && (result.hits.length === 0
        ? <p role="status" className={css.notice}>{t('searchEmpty')}</p>
        : (() => {
          const visibleHits = showAllHits ? result.hits : result.hits.slice(0, 5)
          return <>
            <p role="status" className={css.notice}>{t('searchCountShown', { hits: result.totalHits, shown: visibleHits.length })}</p>
            <ol className={css.searchHits}>
              {visibleHits.map((hit, index) => {
                const hitKey = `${hit.path}:${hit.page ?? ''}:${hit.startLine ?? ''}:${index}`
                const locationText = citation(hit, t)
                const relevanceBadge = formatRelevanceBadge(hit.score)
                const segments = tokenizeSearchHighlight(hit.snippet, activeQuery)
                const isCopied = copiedHitKey === hitKey
                const isCopyFailed = copyFailedHitKey === hitKey
                return (
                  <li key={hitKey} className={css.ocrItem}>
                    <div className={css.searchHitHeader}>
                      <code className={css.searchHitPath}>{hit.path}</code>
                      <div className={css.searchHitControls}>
                        {relevanceBadge !== null && (
                          <span
                            className={css.relevanceBadge}
                            title={t('searchRelevanceLabel', { score: relevanceBadge })}
                            aria-label={t('searchRelevanceLabel', { score: relevanceBadge })}
                            data-avenlo-kb-score=""
                          >
                            {relevanceBadge}
                          </span>
                        )}
                        <button
                          type="button"
                          className={css.copyCitationBtn}
                          aria-label={
                            isCopied
                              ? t('searchCitationCopied')
                              : isCopyFailed
                                ? t('searchCopyCitationFailed')
                                : t('searchCopyCitation')
                          }
                          data-avenlo-kb-copy-citation=""
                          {...(isCopied ? { 'data-copied': 'true' } : {})}
                          {...(isCopyFailed ? { 'data-failed': 'true' } : {})}
                          onClick={() => { void handleCopyCitation(hitKey, hit, locationText) }}
                        >
                          {isCopied
                            ? t('searchCitationCopied')
                            : isCopyFailed
                              ? t('searchCopyCitationFailed')
                              : t('searchCopyCitation')}
                        </button>
                      </div>
                    </div>
                    <div>{locationText}</div>
                    {hit.tableHeader !== undefined && hit.tableHeader.trim() !== '' && (
                      <div className={css.tableHeaderHint}>{t('resultTableHeader', { header: hit.tableHeader })}</div>
                    )}
                    <p className={css.searchSnippet}>
                      {segments.map((segment, segIndex) => (
                        segment.matched
                          ? <mark key={segIndex} className={css.searchMark}>{segment.text}</mark>
                          : <Fragment key={segIndex}>{segment.text}</Fragment>
                      ))}
                    </p>
                  </li>
                )
              })}
            </ol>
            {result.hits.length > 5 && (
              <div className={css.searchActions}>
                <Button type="button" variant="ghost" size="sm" onClick={() => { setShowAllHits(prev => !prev) }}>
                  {showAllHits ? t('searchCollapseHits') : t('searchShowAll', { count: result.hits.length })}
                </Button>
              </div>
            )}
          </>
        })())}
      {renderOriginal !== undefined && (
        <KnowledgeCitations
          citations={verifiedPdfCitations(result, citationWorkspaceId ?? targetId, targetLibraryId)}
          renderOriginal={renderOriginal}
          {...(prefillDraft === undefined ? {} : { prefillDraft })}
          {...(onAskCurrentPage === undefined ? {} : { onAskCurrentPage })}
          {...(sessionId === undefined ? {} : { sessionId })}
          t={t}
        />
      )}
    </section>
  )
}
