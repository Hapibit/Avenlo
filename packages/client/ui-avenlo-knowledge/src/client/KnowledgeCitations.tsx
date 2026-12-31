/** Open verified workspace citations from a settled Tool result or the settings search. */
import { lazy, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState, type JSX } from 'react'
import type { CitationPreviewRequest, CitationSpanCheckResult } from '@deepseek-ai/dsh-avenlo-knowledge/types'
import { isImeComposing, pickDefined } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ToolCallBlock, ToolChatData } from '@deepseek-ai/dsh-client-ui-chat/client'
const LazyCitationPreviewModal = lazy(() =>
  import('./CitationPreviewModal.tsx').then(module => ({ default: module.CitationPreviewModal })),
)
import {
  fetchKnowledgeOriginal,
  type KnowledgeCitation,
  type KnowledgePreviewCitationEntry,
  verifiedPdfCitations,
  verifiedPreviewCitations,
  type VerifyAnswerCitations,
} from './knowledge-citation.ts'
import { formatKnowledgeError, type NS } from './locales.ts'
import type { ReadCitationPreview } from './remote.ts'
import css from './KnowledgeCitations.module.css'

/** Render one physical page from a Host-verified original. */
export type RenderKnowledgeOriginal = (
  data: Uint8Array<ArrayBuffer>,
  page: number,
  canvas: HTMLCanvasElement,
  signal: AbortSignal,
) => Promise<{ readonly width: number; readonly height?: number; readonly numPages?: number }>

/** Pre-fill a lightweight follow-up draft into a Session's composer without submitting it. */
export type PrefillKnowledgeDraft = (sessionId: string, prompt: string) => void | Promise<void>

type CitationProps = PropsLocale<typeof NS> & {
  readonly renderOriginal: RenderKnowledgeOriginal
  readonly sessionId?: string
  readonly citations: readonly KnowledgeCitation[]
  readonly previewCitations?: readonly KnowledgePreviewCitationEntry[]
  readonly citationCheck?: CitationSpanCheckResult | null
  readonly readCitationPreview?: ReadCitationPreview
  readonly onResync?: (citation: KnowledgePreviewCitationEntry, sessionId?: string) => Promise<void> | void
  readonly prefillDraft?: PrefillKnowledgeDraft
  readonly onAskCurrentPage?: (prompt: string) => void | Promise<void>
}

type TurnCitationInjection = Pick<CitationProps, 'renderOriginal' | 'prefillDraft' | 'readCitationPreview' | 'onResync'> & {
  readonly verifyAnswerCitations?: VerifyAnswerCitations
  readonly hooks: { readonly activeSession: HostObservable<string | undefined> }
}

const MAX_DISPLAYED_UNSUPPORTED_TOKENS = 6

function extractClosingAnswerText(closing: {
  readonly finalNode?: { readonly blocks?: readonly { readonly kind: string; readonly text?: string }[] }
} | undefined): string {
  const blocks: unknown = closing?.finalNode?.blocks
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter((block: unknown): block is { readonly kind: 'text'; readonly text: string } =>
      typeof block === 'object' && block !== null && 'kind' in block && block.kind === 'text'
      && 'text' in block && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim()
}

type TurnCitationProps = Pick<PropsRuntime<'conversation.chat.turnTail'>,
  'seq' | 'turn' | 'sessionId' | 'useChat' | 'useWorkspaces' | 'useSession'
> & PropsLocale<typeof NS> & InjectFace<TurnCitationInjection>

const EMPTY_ROWS: readonly ToolChatData[] = []

function citationKey({ workspaceId, libraryId, path, sha256, revisionId, page }: KnowledgeCitation): string {
  return `${workspaceId}\0${libraryId ?? ''}\0${path}\0${sha256}\0${revisionId}\0${page}`
}

function previewCitationKey({
  workspaceId, libraryId, path, sha256, page, startLine, quote,
}: KnowledgePreviewCitationEntry): string {
  return `${workspaceId}\0${libraryId ?? ''}\0${path}\0${sha256}\0${page ?? ''}\0${startLine ?? ''}\0${quote.slice(0, 48)}`
}

/**
 * Add verified PDF and document preview sources below the completed answer in its currently authorized Session.
 * @param props - Completed Turn, current Session hooks, PDF renderer, and live quote preview reader.
 * @returns Citation buttons or null when no authorized references are present.
 */
export function KnowledgeTurnCitations({
  seq, turn, sessionId, useChat, useWorkspaces, useSession, useActiveSession, t, renderOriginal, prefillDraft,
  readCitationPreview, onResync, verifyAnswerCitations,
}: TurnCitationProps): JSX.Element | null {
  const active = useActiveSession(id => id === sessionId)
  const removed = useSession(state => state.removed)
  const workspaceId = useWorkspaces((state) => {
    if (state.error !== null) return undefined
    let matchedId: string | undefined
    for (const item of state.items) {
      if (!item.sessionIds.includes(sessionId)) continue
      if (matchedId !== undefined) return undefined
      matchedId = item.workspaceId
    }
    return matchedId ?? ''
  })
  const closing = turn.data.get('turn-tail')?.closing
  const isSettledTail = active && !removed && workspaceId !== undefined
    && turn.status === 'closed' && closing?.status === 'settled' && closing.finalNode.seq === seq
  const rows = useChat((snapshot) => {
    if (!isSettledTail) return EMPTY_ROWS
    return snapshot.nodes.turnDataSource(turn.turn, 'tool-call').getSnapshot()
  })
  const { pdfCitations, previewCitations, hasKbRetrieval } = useMemo(
    () => citationsInAnswer(rows, seq, workspaceId),
    [rows, seq, workspaceId],
  )
  const answerText = isSettledTail ? extractClosingAnswerText(closing) : ''
  const [citationCheck, setCitationCheck] = useState<CitationSpanCheckResult | null>(null)
  useEffect(() => {
    if (!isSettledTail || !hasKbRetrieval || answerText.length === 0 || verifyAnswerCitations === undefined) {
      setCitationCheck(null)
      return
    }
    const controller = new AbortController()
    void verifyAnswerCitations(sessionId, answerText, turn.turn, controller.signal).then(
      (result) => {
        if (!controller.signal.aborted) setCitationCheck(result)
      },
      () => {
        if (!controller.signal.aborted) setCitationCheck(null)
      },
    )
    return () => { controller.abort() }
  }, [answerText, hasKbRetrieval, isSettledTail, sessionId, turn.turn, verifyAnswerCitations])
  return <KnowledgeCitations
    key={`${sessionId}\0${workspaceId ?? ''}\0${turn.turn}`}
    citations={pdfCitations}
    previewCitations={previewCitations}
    citationCheck={citationCheck}
    sessionId={sessionId}
    t={t}
    renderOriginal={renderOriginal}
    {...pickDefined({ prefillDraft, readCitationPreview, onResync })}
  />
}

function citationsInAnswer(rows: readonly ToolChatData[], seq: number, workspaceId: string | undefined): {
  readonly pdfCitations: readonly KnowledgeCitation[]
  readonly previewCitations: readonly KnowledgePreviewCitationEntry[]
  readonly hasKbRetrieval: boolean
} {
  if (workspaceId === undefined) return { pdfCitations: [], previewCitations: [], hasKbRetrieval: false }
  const citations = new Map<string, KnowledgeCitation>()
  const previews = new Map<string, KnowledgePreviewCitationEntry>()
  let hasKbRetrieval = false
  const pending: ToolCallBlock[] = rows.map(row => row.root)
  for (const block of pending) {
    if ('kind' in block && !block.isError && block.seq < seq &&
      ['', 'avenlo_kb_search', 'avenlo_kb_read'].includes(block.name)) {
      if (block.name === 'avenlo_kb_search' || block.name === 'avenlo_kb_read') hasKbRetrieval = true
      for (const citation of verifiedPdfCitations(block.meta, workspaceId)) {
        if (citations.size >= 20) break
        citations.set(citationKey(citation), citation)
      }
      for (const preview of verifiedPreviewCitations(block.meta, workspaceId)) {
        if (previews.size >= 20) break
        previews.set(previewCitationKey(preview), preview)
      }
    }
    if (citations.size >= 20 && previews.size >= 20 && hasKbRetrieval) break
    for (const child of block.subCalls) pending.push(child)
  }
  return { pdfCitations: Array.from(citations.values()), previewCitations: Array.from(previews.values()), hasKbRetrieval }
}

/**
 * Display verified sources and open either a physical PDF page or quote-highlighted document modal.
 * @param props - Read-verified references and their viewers.
 * @returns Localized source actions and active modal viewer.
 */
export function KnowledgeCitations({
  citations,
  previewCitations = [],
  citationCheck = null,
  readCitationPreview,
  onResync,
  renderOriginal,
  sessionId,
  t,
  prefillDraft,
  onAskCurrentPage,
}: CitationProps): JSX.Element | null {
  const [selection, setSelection] = useState<string>()
  const [previewSelection, setPreviewSelection] = useState<string>()
  const citation = citations.find(item => citationKey(item) === selection)
  const visiblePreviews = readCitationPreview === undefined ? [] : previewCitations
  const previewCitation = visiblePreviews.find(item => previewCitationKey(item) === previewSelection)
  const previewRequest = useMemo<CitationPreviewRequest | undefined>(() => {
    if (previewCitation === undefined) return undefined
    return {
      path: previewCitation.path,
      quote: previewCitation.quote,
      expectedSha256: previewCitation.sha256,
      ...pickDefined({
        libraryId: previewCitation.libraryId,
        workspaceId: previewCitation.workspaceId !== '' ? previewCitation.workspaceId : undefined,
        page: previewCitation.page,
        startLine: previewCitation.startLine,
        endLine: previewCitation.endLine,
      }),
    }
  }, [
    previewCitation?.endLine,
    previewCitation?.libraryId,
    previewCitation?.page,
    previewCitation?.path,
    previewCitation?.quote,
    previewCitation?.sha256,
    previewCitation?.startLine,
    previewCitation?.workspaceId,
  ])
  const handlePreviewResync = useMemo<(() => Promise<void> | void) | undefined>(() => {
    if (onResync === undefined || previewCitation === undefined) return undefined
    return () => onResync(previewCitation, sessionId)
  }, [onResync, previewCitation, sessionId])
  const closePreview = useCallback(() => { setPreviewSelection(undefined) }, [])
  const closeOriginal = useCallback(() => { setSelection(undefined) }, [])
  const hasCheckBadge = citationCheck !== null && (
    citationCheck.verified || citationCheck.unsupportedTokens.length > 0
  )
  if (citations.length === 0 && visiblePreviews.length === 0 && !hasCheckBadge) return null
  const formatUnsupportedSummary = (tokens: readonly string[]): string => {
    const shown = tokens.slice(0, MAX_DISPLAYED_UNSUPPORTED_TOKENS).join('、')
    const overflow = tokens.length - MAX_DISPLAYED_UNSUPPORTED_TOKENS
    return overflow > 0
      ? `${shown}${t('citationCheckMoreSuffix', { count: overflow })}`
      : shown
  }
  const formatPreviewLabel = (source: KnowledgePreviewCitationEntry): string => {
    const baseName = source.path.split('/').at(-1) ?? source.path
    if (source.startLine !== undefined) {
      const lines = source.endLine !== undefined && source.endLine > source.startLine
        ? `${source.startLine}–${source.endLine}`
        : String(source.startLine)
      return t('openPreviewCitationLines', { path: baseName, lines })
    }
    if (source.page !== undefined) {
      return t('openOriginalPage', { path: baseName, page: source.page })
    }
    return t('openPreviewCitationDoc', { path: baseName })
  }
  const checkBadge = hasCheckBadge
    ? citationCheck.verified
      ? (
        <span
          role="status"
          className={`${css.citationCheck} ${css.citationCheckVerified}`}
          data-avenlo-kb-citation-check="verified"
          title={citationCheck.matchedTokens.length > 0
            ? t('citationCheckMatchedTitle', { items: citationCheck.matchedTokens.join('、') })
            : undefined}
        >
          {t('citationCheckVerified')}
        </span>
      )
      : (
        <span
          role="status"
          className={`${css.citationCheck} ${css.citationCheckUnverified}`}
          data-avenlo-kb-citation-check="unverified"
          title={citationCheck.unsupportedTokens.join('、')}
        >
          {t('citationCheckUnverified', { items: formatUnsupportedSummary(citationCheck.unsupportedTokens) })}
        </span>
      )
    : null
  return <>
    <div className={css.citationsRow}>
      {(citations.length > 0 || visiblePreviews.length > 0) && (
        <ul className={css.citations} aria-label={t('verifiedSources')}>
          {citations.map((source) => {
            const key = citationKey(source)
            return <li key={key}>
              <button type="button" className={css.citation} title={source.path} onClick={() => { setSelection(key) }}>
                {t('openOriginalPage', { path: source.path.split('/').at(-1) ?? source.path, page: source.page })}
              </button>
            </li>
          })}
          {visiblePreviews.map((source) => {
            const key = previewCitationKey(source)
            return <li key={`preview:${key}`}>
              <button
                type="button"
                className={css.citation}
                title={source.path}
                data-avenlo-kb-preview-citation=""
                onClick={() => { setPreviewSelection(key) }}
              >
                {formatPreviewLabel(source)}
              </button>
            </li>
          })}
        </ul>
      )}
      {checkBadge}
    </div>
    {citation !== undefined && <OriginalPage key={selection} citation={citation} renderOriginal={renderOriginal}
      sessionId={sessionId} t={t} close={closeOriginal}
      {...(prefillDraft === undefined ? {} : { prefillDraft })}
      {...(onAskCurrentPage === undefined ? {} : { onAskCurrentPage })} />}
    {previewRequest !== undefined && readCitationPreview !== undefined && (
      <Suspense fallback={null}>
        <LazyCitationPreviewModal
          key={previewSelection}
          request={previewRequest}
          readCitationPreview={readCitationPreview}
          onClose={closePreview}
          sessionId={sessionId}
          {...(handlePreviewResync === undefined ? {} : { onResync: handlePreviewResync })}
          t={t}
        />
      </Suspense>
    )}
  </>
}

const ZOOM_STEPS = [0.75, 1, 1.25, 1.5, 2] as const

function OriginalPage({ citation, sessionId, renderOriginal, t, close, prefillDraft, onAskCurrentPage }: Pick<CitationProps, 'renderOriginal' | 't' | 'prefillDraft' | 'onAskCurrentPage'> & {
  readonly citation: KnowledgeCitation
  readonly sessionId: string | undefined
  readonly close: () => void
}): JSX.Element {
  const title = useId()
  const dialog = useRef<HTMLDialogElement>(null)
  const backdropPointerDownRef = useRef(false)
  const canvas = useRef<HTMLCanvasElement>(null)
  const pdfBytesRef = useRef<Uint8Array<ArrayBuffer> | null>(null)
  const [currentPage, setCurrentPage] = useState(citation.page)
  const [numPages, setNumPages] = useState<number>()
  const [baseWidth, setBaseWidth] = useState<number>()
  const [zoomIndex, setZoomIndex] = useState(1)
  const [phase, setPhase] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [attempt, setAttempt] = useState(0)
  const [prefillError, setPrefillError] = useState<string | null>(null)
  const { workspaceId, libraryId, path, sha256, revisionId, format } = citation
  const zoom = ZOOM_STEPS[zoomIndex] ?? 1
  const zoomRef = useRef(zoom)
  zoomRef.current = zoom

  useEffect(() => { dialog.current?.showModal() }, [])

  useEffect(() => {
    const target = canvas.current
    if (target === null) return
    const request = new AbortController()
    const { signal } = request
    setPhase('loading')
    void (async () => {
      try {
        let data = pdfBytesRef.current
        if (data === null) {
          data = await fetchKnowledgeOriginal(
            { workspaceId, ...(libraryId === undefined ? {} : { libraryId }), path, sha256, revisionId, page: currentPage, format },
            sessionId,
            signal,
          )
          if (!signal.aborted) pdfBytesRef.current = data
        }
        const size = await renderOriginal(data, currentPage, target, signal)
        if (!signal.aborted) {
          setBaseWidth(size.width)
          target.style.width = `${Math.round(size.width * zoomRef.current)}px`
          if ('numPages' in size && typeof size.numPages === 'number' && Number.isSafeInteger(size.numPages) && size.numPages >= 1) {
            setNumPages(size.numPages)
          }
          setPhase('ready')
        }
      } catch (_error) {
        // The Host or renderer might no longer be able to serve this version.
        if (!signal.aborted) setPhase('failed')
      }
    })()
    return () => { request.abort() }
  }, [attempt, currentPage, format, libraryId, path, renderOriginal, revisionId, sessionId, sha256, workspaceId])

  useEffect(() => {
    const target = canvas.current
    if (target !== null && baseWidth !== undefined) {
      target.style.width = `${Math.round(baseWidth * zoom)}px`
    }
  }, [baseWidth, zoom])

  const canGoPrev = currentPage > 1
  const canGoNext = numPages === undefined ? phase !== 'failed' : currentPage < numPages
  const goPrev = () => { if (canGoPrev) setCurrentPage(p => Math.max(1, p - 1)) }
  const goNext = () => { if (canGoNext) setCurrentPage(p => p + 1) }
  const displayName = path.split('/').at(-1) ?? path
  const canAskCurrentPage = onAskCurrentPage !== undefined || (prefillDraft !== undefined && sessionId !== undefined)
  const reportPrefillFailure = (error: unknown): void => {
    const detail = error instanceof Error && error.message.trim() !== ''
      ? formatKnowledgeError(error, t)
      : t('prefillDraftFailed')
    setPrefillError(detail)
  }
  const prefillCurrentPageDraft = (
    draftKey: 'pdfAskCurrentPageDraft' | 'pdfStudyLabDraft' | 'pdfStudyGraphDraft',
  ): void => {
    const draft = t(draftKey, { path: displayName, page: currentPage })
    setPrefillError(null)
    try {
      const pending = onAskCurrentPage !== undefined
        ? onAskCurrentPage(draft)
        : prefillDraft !== undefined && sessionId !== undefined
          ? prefillDraft(sessionId, draft)
          : undefined
      if (pending !== undefined && typeof pending === 'object' && 'then' in pending) {
        void pending.then(
          () => { dialog.current?.close() },
          (error: unknown) => { reportPrefillFailure(error) },
        )
      } else {
        dialog.current?.close()
      }
    } catch (error) {
      reportPrefillFailure(error)
    }
  }
  const studyShortcuts = [
    { action: 'lab', labelKey: 'pdfStudyLab', draftKey: 'pdfStudyLabDraft' },
    { action: 'graph', labelKey: 'pdfStudyGraph', draftKey: 'pdfStudyGraphDraft' },
  ] as const

  return <dialog
    ref={dialog}
    className={css.preview}
    aria-labelledby={title}
    onClose={close}
    onPointerDown={(event) => {
      backdropPointerDownRef.current = event.target === dialog.current
    }}
    onClick={(event) => {
      const startedOnBackdrop = backdropPointerDownRef.current
      backdropPointerDownRef.current = false
      if (startedOnBackdrop && event.target === dialog.current) {
        dialog.current.close()
      }
    }}
    onKeyDown={(event) => {
      if (event.key === 'Escape' && !isImeComposing(event)) {
        event.stopPropagation()
        return
      }
      if (event.altKey || event.ctrlKey || event.metaKey) return
      if (event.key === 'ArrowLeft') {
        event.preventDefault()
        goPrev()
      } else if (event.key === 'ArrowRight') {
        event.preventDefault()
        goNext()
      }
    }}
  >
    <header className={css.header}>
      <h2 id={title} title={path}>{t('originalPageTitle', { path: displayName, page: currentPage })}</h2>
      <div className={css.headerActions}>
        {canAskCurrentPage && (
          <>
            <button
              className={css.citation}
              type="button"
              data-knowledge-pdf-ask-page=""
              onClick={() => { prefillCurrentPageDraft('pdfAskCurrentPageDraft') }}
            >
              {t('pdfAskCurrentPage')}
            </button>
            <div className={css.studyChips} role="group" aria-label={t('pdfStudyShortcutsLabel')}>
              {studyShortcuts.map(({ action, labelKey, draftKey }) => (
                <button
                  key={action}
                  className={css.studyChip}
                  type="button"
                  data-knowledge-pdf-study-action={action}
                  onClick={() => { prefillCurrentPageDraft(draftKey) }}
                >
                  {t(labelKey)}
                </button>
              ))}
            </div>
          </>
        )}
        <button className={css.citation} type="button" onClick={() => { dialog.current?.close() }}>{t('closeOriginal')}</button>
      </div>
    </header>
    {prefillError !== null && (
      <div className={css.prefillErrorBar} data-knowledge-prefill-error="">
        <p role="alert" className={css.prefillErrorText}>{prefillError}</p>
        <button className={css.citation} type="button" onClick={() => { setPrefillError(null) }}>
          {t('dismissError')}
        </button>
      </div>
    )}
    <div className={css.content}>
      {phase === 'loading' && <p role="status">{t('loadingOriginal')}</p>}
      {phase === 'failed' && <div>
        <p role="alert">{t('originalUnavailable')}</p>
        <button className={css.citation} type="button" onClick={() => {
          setPhase('loading')
          setAttempt(value => value + 1)
        }}>{t('retryStatus')}</button>
      </div>}
      <canvas key={`${attempt}:${currentPage}`} ref={canvas} hidden={phase !== 'ready'} aria-label={t('resultPage', { page: currentPage })} data-knowledge-pdf-page={currentPage} />
    </div>
    <footer className={css.footer}>
      <div className={css.toolbarGroup}>
        <button className={css.citation} type="button" disabled={!canGoPrev} onClick={goPrev}>{t('pdfPrevPage')}</button>
        <span className={css.pageLabel}>
          {numPages !== undefined
            ? t('pdfPageStatus', { page: currentPage, total: numPages })
            : t('pdfPageOnlyStatus', { page: currentPage })}
        </span>
        <button className={css.citation} type="button" disabled={!canGoNext} onClick={goNext}>{t('pdfNextPage')}</button>
      </div>
      <div className={css.toolbarGroup}>
        <button className={css.citation} type="button" disabled={zoomIndex <= 0} onClick={() => { setZoomIndex(idx => Math.max(0, idx - 1)) }}>{t('pdfZoomOut')}</button>
        <span className={css.pageLabel}>{Math.round(zoom * 100)}%</span>
        <button className={css.citation} type="button" disabled={zoomIndex >= ZOOM_STEPS.length - 1} onClick={() => { setZoomIndex(idx => Math.min(ZOOM_STEPS.length - 1, idx + 1)) }}>{t('pdfZoomIn')}</button>
        {zoomIndex !== 1 && (
          <button className={css.citation} type="button" onClick={() => { setZoomIndex(1) }}>{t('pdfZoomReset')}</button>
        )}
      </div>
    </footer>
  </dialog>
}
