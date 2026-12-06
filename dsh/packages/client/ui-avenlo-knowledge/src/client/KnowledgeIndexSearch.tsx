/** Test retrieval against an existing workspace index with optional path prefix and file-format filters. */
import { useEffect, useRef, useState } from 'react'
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
  const [pathPrefix, setPathPrefix] = useState('')
  const [selectedFormats, setSelectedFormats] = useState<readonly KnowledgeFileFormat[]>([])
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<KnowledgeSearchResponse | null>(null)
  const [showAllHits, setShowAllHits] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  const request = useRef<AbortController | undefined>(undefined)

  useEffect(() => () => {
    request.current?.abort()
    request.current = undefined
  }, [])

  const resetActiveRequest = (): void => {
    request.current?.abort()
    request.current = undefined
    setBusy(false)
    setResult(null)
    setShowAllHits(false)
    setFailed(null)
  }

  const runSearch = async (): Promise<void> => {
    const text = query.trim()
    if (text === '' || request.current !== undefined) return
    const controller = new AbortController()
    request.current = controller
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
              {visibleHits.map((hit, index) => (
                <li key={`${hit.path}:${hit.page ?? ''}:${hit.startLine ?? ''}:${index}`} className={css.ocrItem}>
                  <code>{hit.path}</code>
                  <div>{citation(hit, t)}</div>
                  {hit.tableHeader !== undefined && hit.tableHeader.trim() !== '' && (
                    <div className={css.tableHeaderHint}>{t('resultTableHeader', { header: hit.tableHeader })}</div>
                  )}
                  <p>{hit.snippet}</p>
                </li>
              ))}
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
