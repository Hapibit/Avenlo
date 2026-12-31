/** Test retrieval against an existing workspace index with optional path prefix and file-format filters. */
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type * as React from 'react'
import { isImeComposing, pickDefined } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  CitationPreviewRequest,
  KnowledgeFileFormat,
  KnowledgeSearchFilter,
  KnowledgeSearchHit,
  KnowledgeSearchResponse,
} from '@deepseek-ai/dsh-avenlo-knowledge/types'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { CitationPreviewModal } from './CitationPreviewModal.tsx'
import css from './KnowledgeEntry.module.css'
import { formatKnowledgeError, type KnowledgeUiKey, type NS } from './locales.ts'
import { KnowledgeCitations, type PrefillKnowledgeDraft, type RenderKnowledgeOriginal } from './KnowledgeCitations.tsx'
import { verifiedPdfCitations } from './knowledge-citation.ts'
import type { ReadCitationPreview } from './remote.ts'
import {
  describeRelevanceScore,
  formatSearchHitCitation,
  recordRecentSearchQuery,
  tokenizeSearchHighlight,
} from './search-highlight.ts'

const COPY_RECEIPT_MS = 2000
const CODE_PATH_RE = /\.(?:[cm]?[jt]sx?|py|java|kt|go|rs|c|cc|cpp|h|hpp|cs|rb|php|sh|bash|zsh|ps1|sql|json|ya?ml|toml|xml|css|scss|html)$/iu

const RETRIEVAL_MODE_LABEL: Record<NonNullable<KnowledgeSearchResponse['retrievalMode']>, KnowledgeUiKey> = {
  lexical: 'searchModeLexical',
  vector: 'searchModeVector',
  hybrid: 'searchModeHybrid',
}

function isCodeLikePath(path: string): boolean {
  return CODE_PATH_RE.test(path.trim())
}

function isSearchResponse(value: unknown): value is KnowledgeSearchResponse {
  return typeof value === 'object' && value !== null && Array.isArray(Reflect.get(value, 'hits'))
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

function citation(hit: KnowledgeSearchHit, ordinal: number, t: PropsLocale<typeof NS>['t']): string {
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
  if (hit.source !== undefined && location.filter(Boolean).length === 0) location.push(t('ragflowCitation', { index: ordinal }))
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
  readCitationPreview,
  onResyncCitation,
  prefillDraft,
  onAskCurrentPage,
  externalQuery,
  refreshToken,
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
  readonly readCitationPreview?: ReadCitationPreview
  readonly onResyncCitation?: () => Promise<void> | void
  readonly prefillDraft?: PrefillKnowledgeDraft
  readonly onAskCurrentPage?: (prompt: string) => void | Promise<void>
  readonly externalQuery?: { readonly query: string; readonly seq: number }
  readonly refreshToken?: number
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
  const [expandedHitKey, setExpandedHitKey] = useState<string | null>(null)
  const [draftAppliedHitKey, setDraftAppliedHitKey] = useState<string | null>(null)
  const [citationRequest, setCitationRequest] = useState<CitationPreviewRequest | null>(null)
  const request = useRef<AbortController | undefined>(undefined)
  const silentRefreshRef = useRef<AbortController | undefined>(undefined)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastExternalSeqRef = useRef(0)
  const lastRefreshTokenRef = useRef(refreshToken)
  const mountedRef = useRef(true)

  const visibleHits = useMemo(
    () => (result === null ? [] : (showAllHits ? result.hits : result.hits.slice(0, 5))),
    [result, showAllHits],
  )
  const highlightedSegmentsByHit = useMemo(
    () => visibleHits.map(hit => tokenizeSearchHighlight(hit.snippet, activeQuery)),
    [visibleHits, activeQuery],
  )
  const expandedExcerptSegments = useMemo(() => {
    if (expandedHitKey === null) return null
    const hit = visibleHits.find(
      (item, index) => `${item.path}:${item.page ?? ''}:${item.startLine ?? ''}:${index}` === expandedHitKey,
    )
    if (hit === undefined) return null
    return tokenizeSearchHighlight(hit.snippet.replace(/\r\n?/gu, '\n').trim(), activeQuery)
  }, [visibleHits, expandedHitKey, activeQuery])
  const verifiedCitations = useMemo(
    () => (renderOriginal === undefined
      ? []
      : verifiedPdfCitations(result, citationWorkspaceId ?? targetId, targetLibraryId)),
    [renderOriginal, result, citationWorkspaceId, targetId, targetLibraryId],
  )

  const clearCopyFeedback = (): void => {
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current)
      copyTimerRef.current = null
    }
    if (draftTimerRef.current !== null) {
      clearTimeout(draftTimerRef.current)
      draftTimerRef.current = null
    }
    setCopiedHitKey(null)
    setCopyFailedHitKey(null)
    setDraftAppliedHitKey(null)
  }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      request.current?.abort()
      request.current = undefined
      silentRefreshRef.current?.abort()
      silentRefreshRef.current = undefined
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
      if (draftTimerRef.current !== null) {
        clearTimeout(draftTimerRef.current)
        draftTimerRef.current = null
      }
    }
  }, [])

  const resetActiveRequest = (): void => {
    request.current?.abort()
    request.current = undefined
    silentRefreshRef.current?.abort()
    silentRefreshRef.current = undefined
    clearCopyFeedback()
    setExpandedHitKey(null)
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
    silentRefreshRef.current?.abort()
    silentRefreshRef.current = undefined
    const controller = new AbortController()
    request.current = controller
    clearCopyFeedback()
    setExpandedHitKey(null)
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

  const runSearchRef = useRef(runSearch)
  runSearchRef.current = runSearch

  useEffect(() => {
    if (externalQuery === undefined || externalQuery.seq <= lastExternalSeqRef.current) return
    const trimmed = externalQuery.query.trim()
    if (trimmed === '') return
    lastExternalSeqRef.current = externalQuery.seq
    setQuery(trimmed)
    void runSearchRef.current(trimmed)
  }, [externalQuery])

  const latestSearchStateRef = useRef({
    activeQuery,
    hasResult: result !== null,
    search,
    targetId,
    hidePathPrefix,
    pathPrefix,
    selectedFormats,
  })
  latestSearchStateRef.current = {
    activeQuery,
    hasResult: result !== null,
    search,
    targetId,
    hidePathPrefix,
    pathPrefix,
    selectedFormats,
  }

  useEffect(() => {
    if (refreshToken === undefined || refreshToken === lastRefreshTokenRef.current) {
      lastRefreshTokenRef.current = refreshToken
      return
    }
    lastRefreshTokenRef.current = refreshToken
    const snapshot = latestSearchStateRef.current
    if (snapshot.activeQuery === '' || !snapshot.hasResult || request.current !== undefined) return
    silentRefreshRef.current?.abort()
    const controller = new AbortController()
    silentRefreshRef.current = controller
    const trimmedPrefix = snapshot.hidePathPrefix ? '' : snapshot.pathPrefix.trim()
    const filter: KnowledgeSearchFilter | undefined =
      trimmedPrefix !== '' || snapshot.selectedFormats.length > 0
        ? {
          ...(trimmedPrefix !== '' ? { pathPrefix: trimmedPrefix } : {}),
          ...(snapshot.selectedFormats.length > 0 ? { formats: snapshot.selectedFormats } : {}),
        }
        : undefined
    void (async () => {
      try {
        const matches: unknown = filter === undefined
          ? await snapshot.search(snapshot.targetId, snapshot.activeQuery, controller.signal)
          : await snapshot.search(snapshot.targetId, snapshot.activeQuery, controller.signal, filter)
        if (!controller.signal.aborted && mountedRef.current && isSearchResponse(matches)) {
          setResult(matches)
        }
      } catch (error: unknown) {
        if (!controller.signal.aborted) {
          console.debug('[ui-avenlo-knowledge] background search refresh skipped:', error)
        }
      } finally {
        if (silentRefreshRef.current === controller) silentRefreshRef.current = undefined
      }
    })()
  }, [refreshToken])

  const canDraftToSession = onAskCurrentPage !== undefined || (prefillDraft !== undefined && sessionId !== undefined)

  const handleApplyHitDraft = async (
    hitKey: string,
    hit: KnowledgeSearchHit,
    locationText: string,
    kind: 'ask' | 'note',
  ): Promise<void> => {
    const excerpt = hit.snippet.replace(/\r\n?/gu, '\n').trim().slice(0, 600)
    const locationPart = locationText.trim() === '' ? '' : `（${locationText.trim()}）`
    const draft = t(kind === 'ask' ? 'searchAskHitDraft' : 'searchNoteHitDraft', {
      path: hit.path,
      location: locationPart,
      snippet: excerpt,
    })
    if (onAskCurrentPage !== undefined) {
      await onAskCurrentPage(draft)
    } else if (prefillDraft !== undefined && sessionId !== undefined) {
      await prefillDraft(sessionId, draft)
    } else {
      await handleCopyCitation(hitKey, hit, locationText)
      return
    }
    if (!mountedRef.current) return
    if (draftTimerRef.current !== null) {
      clearTimeout(draftTimerRef.current)
      draftTimerRef.current = null
    }
    setDraftAppliedHitKey(`${hitKey}:${kind}`)
    draftTimerRef.current = setTimeout(() => {
      draftTimerRef.current = null
      if (!mountedRef.current) return
      setDraftAppliedHitKey(prev => (prev === `${hitKey}:${kind}` ? null : prev))
    }, COPY_RECEIPT_MS)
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
              if (isImeComposing(event)) {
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

  const dismissFailed = useCallback(() => { setFailed(null) }, [])
  const toggleShowAllHits = useCallback(() => { setShowAllHits(prev => !prev) }, [])
  const closeCitationPreview = useCallback(() => { setCitationRequest(null) }, [])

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
              if (isImeComposing(event)) {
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
          <Button type="button" variant="ghost" size="sm" onClick={dismissFailed}>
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
        : <>
          <p role="status" className={css.notice}>{t('searchCountShown', { hits: result.totalHits, shown: visibleHits.length })}</p>
          <ol className={css.searchHits}>
            {visibleHits.map((hit, index) => {
              const hitKey = `${hit.path}:${hit.page ?? ''}:${hit.startLine ?? ''}:${index}`
              const locationText = citation(hit, index + 1, t)
              const relevance = describeRelevanceScore(hit.score)
              const relevanceLabel = relevance === null
                ? null
                : t(
                  relevance.kind === 'ratio' ? 'searchRelevanceRatioLabel' : 'searchRelevanceScoreLabel',
                  { score: relevance.value },
                )
              const segments = highlightedSegmentsByHit[index] ?? [{ text: hit.snippet, matched: false }]
              const isCopied = copiedHitKey === hitKey
              const isCopyFailed = copyFailedHitKey === hitKey
              const isNonPdf = hit.format !== 'pdf'
              const isExpanded = expandedHitKey === hitKey
              const isAskApplied = draftAppliedHitKey === `${hitKey}:ask`
              const isNoteApplied = draftAppliedHitKey === `${hitKey}:note`
              const drawerSegments = expandedExcerptSegments ?? segments
              const codePreview = isCodeLikePath(hit.path)
              return (
                <li
                  key={hitKey}
                  className={css.ocrItem}
                  {...(hit.source === undefined ? {} : { 'data-chunk-id': hit.source.chunkId })}
                >
                  <div className={css.searchHitHeader}>
                    <code className={css.searchHitPath}>{hit.path}</code>
                    <div className={css.searchHitControls}>
                      {relevance !== null && relevanceLabel !== null && (
                        <span
                          className={css.relevanceBadge}
                          title={relevanceLabel}
                          aria-label={relevanceLabel}
                          data-avenlo-kb-score=""
                          data-score-kind={relevance.kind}
                        >
                          {relevanceLabel}
                        </span>
                      )}
                      {isNonPdf && (
                        <button
                          type="button"
                          className={css.copyCitationBtn}
                          aria-expanded={isExpanded}
                          data-avenlo-kb-preview-toggle=""
                          data-expanded={isExpanded ? 'true' : undefined}
                          onClick={() => {
                            setExpandedHitKey(prev => (prev === hitKey ? null : hitKey))
                          }}
                        >
                          {isExpanded ? t('searchHideExcerpt') : t('searchPreviewExcerpt')}
                        </button>
                      )}
                      {readCitationPreview !== undefined && (
                        <button
                          type="button"
                          className={css.copyCitationBtn}
                          data-avenlo-kb-citation-preview=""
                          onClick={() => {
                            setCitationRequest({
                              ...pickDefined({
                                libraryId: hit.libraryId ?? targetLibraryId,
                                workspaceId: citationWorkspaceId !== undefined && citationWorkspaceId !== ''
                                  ? citationWorkspaceId
                                  : undefined,
                                page: hit.page,
                                startLine: hit.startLine,
                                endLine: hit.endLine,
                                expectedSha256: hit.sha256,
                              }),
                              path: hit.path,
                              quote: hit.snippet,
                            })
                          }}
                        >
                          {t('citationPreviewOpen')}
                        </button>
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
                  {isNonPdf && isExpanded && (
                    <div
                      className={css.excerptDrawer}
                      role="region"
                      aria-label={t('searchExcerptLabel', { path: hit.path })}
                      data-avenlo-kb-preview-drawer=""
                    >
                      <div className={css.excerptMeta}>
                        <span className={css.excerptFormatPill}>{t(formatLocaleKey(hit.format))}</span>
                        {locationText !== '' && <span className={css.excerptLocation}>{locationText}</span>}
                        {hit.libraryName !== undefined && hit.libraryName.trim() !== '' && (
                          <span className={css.excerptLocation}>{t('libraryBadge', { name: hit.libraryName })}</span>
                        )}
                      </div>
                      {codePreview ? (
                        <pre className={css.excerptCode}>
                          <code>
                            {drawerSegments.map((segment, segIndex) => (
                              segment.matched
                                ? <mark key={segIndex} className={css.searchMark}>{segment.text}</mark>
                                : <Fragment key={segIndex}>{segment.text}</Fragment>
                            ))}
                          </code>
                        </pre>
                      ) : (
                        <div className={css.excerptProse}>
                          {drawerSegments.map((segment, segIndex) => (
                            segment.matched
                              ? <mark key={segIndex} className={css.searchMark}>{segment.text}</mark>
                              : <Fragment key={segIndex}>{segment.text}</Fragment>
                          ))}
                        </div>
                      )}
                      <div className={css.excerptActions}>
                        {canDraftToSession && (
                          <button
                            type="button"
                            className={css.copyCitationBtn}
                            data-avenlo-kb-ask-hit=""
                            {...(isAskApplied ? { 'data-copied': 'true' } : {})}
                            onClick={() => { void handleApplyHitDraft(hitKey, hit, locationText, 'ask') }}
                          >
                            {isAskApplied ? t('searchHitDraftApplied') : t('searchAskHit')}
                          </button>
                        )}
                        <button
                          type="button"
                          className={css.copyCitationBtn}
                          data-avenlo-kb-note-hit=""
                          {...(isNoteApplied ? { 'data-copied': 'true' } : {})}
                          onClick={() => { void handleApplyHitDraft(hitKey, hit, locationText, 'note') }}
                        >
                          {isNoteApplied
                            ? t('searchHitDraftApplied')
                            : canDraftToSession ? t('searchNoteHit') : t('searchCopyNote')}
                        </button>
                      </div>
                    </div>
                  )}
                </li>
              )
            })}
          </ol>
          {result.hits.length > 5 && (
            <div className={css.searchActions}>
              <Button type="button" variant="ghost" size="sm" onClick={toggleShowAllHits}>
                {showAllHits ? t('searchCollapseHits') : t('searchShowAll', { count: result.hits.length })}
              </Button>
            </div>
          )}
        </>)}
      {renderOriginal !== undefined && (
        <KnowledgeCitations
          citations={verifiedCitations}
          renderOriginal={renderOriginal}
          {...(prefillDraft === undefined ? {} : { prefillDraft })}
          {...(onAskCurrentPage === undefined ? {} : { onAskCurrentPage })}
          {...(sessionId === undefined ? {} : { sessionId })}
          t={t}
        />
      )}
      {citationRequest !== null && readCitationPreview !== undefined && (
        <CitationPreviewModal
          request={citationRequest}
          readCitationPreview={readCitationPreview}
          onClose={closeCitationPreview}
          {...(sessionId === undefined ? {} : { sessionId })}
          {...(onResyncCitation === undefined ? {} : { onResync: onResyncCitation })}
          t={t}
        />
      )}
    </section>
  )
}
