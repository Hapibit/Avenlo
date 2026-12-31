/** Accessible quote-and-retrieve source citation modal with sub-span highlight and stale-hash warning. */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type * as React from 'react'
import type { CitationPreviewRequest, CitationPreviewResult } from '@deepseek-ai/dsh-avenlo-knowledge/types'
import {
  AVENLO_EXPLAIN_REACTION_EVENT,
  CLIENT_STUDY_FIELD_LIMITS,
  pickDefined,
  sanitizeClientStudySourceRef,
  sliceClientUtf16Safe,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { Button, StateDot, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { PrefillKnowledgeDraft } from './KnowledgeCitations.tsx'
import css from './KnowledgeEntry.module.css'
import { formatKnowledgeError, type NS } from './locales.ts'
import type { ReadCitationPreview } from './remote.ts'

/** Props for {@link CitationPreviewModal}. */
export interface CitationPreviewModalProps {
  readonly request: CitationPreviewRequest
  readonly title?: string | undefined
  readonly sessionId?: string | undefined
  readonly readCitationPreview: ReadCitationPreview
  readonly prefillDraft?: PrefillKnowledgeDraft | undefined
  readonly onResync?: (() => Promise<void> | void) | undefined
  readonly onClose: () => void
  readonly t: PropsLocale<typeof NS>['t']
}

function formatLineRange(startLine: number, endLine?: number): string {
  return endLine !== undefined && endLine > startLine ? `${startLine}–${endLine}` : String(startLine)
}

function formatSourceLocation(result: CitationPreviewResult, t: PropsLocale<typeof NS>['t']): string | null {
  if (result.page !== undefined && result.startLine !== undefined) {
    return t('citationPreviewPageLine', {
      page: result.page,
      lines: formatLineRange(result.startLine, result.endLine),
    })
  }
  if (result.startLine !== undefined) {
    return t('citationPreviewLineRange', { lines: formatLineRange(result.startLine, result.endLine) })
  }
  if (result.page !== undefined) {
    return t('resultPage', { page: result.page })
  }
  return null
}

type PreviewFetchState =
  | { readonly key: string; readonly status: 'loading' }
  | { readonly key: string; readonly status: 'ready'; readonly result: CitationPreviewResult }
  | { readonly key: string; readonly status: 'error'; readonly error: string }

/**
 * Display surrounding source text for a search result or citation, highlighting the matched sub-span
 * and warning when the live file's SHA-256 hash differs from the indexed citation snapshot.
 */
export function CitationPreviewModal({
  request,
  title,
  sessionId,
  readCitationPreview,
  prefillDraft,
  onResync,
  onClose,
  t,
}: CitationPreviewModalProps): React.JSX.Element {
  const titleId = useId()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const backdropDownRef = useRef(false)
  const mountedRef = useRef(true)
  const closedRef = useRef(false)
  const [resyncing, setResyncing] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [resyncedIdentity, setResyncedIdentity] = useState<string | null>(null)
  const [resyncError, setResyncError] = useState<{ readonly key: string; readonly message: string } | null>(null)
  const [addingToStudyKey, setAddingToStudyKey] = useState<string | null>(null)
  const [addedToStudyKey, setAddedToStudyKey] = useState<string | null>(null)
  const [addToStudyError, setAddToStudyError] = useState<{ readonly key: string; readonly message: string } | null>(null)
  const [askError, setAskError] = useState<string | null>(null)
  const studyReqSeqRef = useRef(0)
  const latestRequestIdentityRef = useRef('')
  const tRef = useRef(t)
  tRef.current = t

  const {
    libraryId,
    workspaceId,
    path,
    quote,
    page,
    startLine,
    endLine,
    expectedSha256,
  } = request
  const requestIdentity = JSON.stringify([
    libraryId ?? '',
    workspaceId ?? '',
    path,
    expectedSha256 ?? '',
    page ?? null,
    startLine ?? null,
    endLine ?? null,
    quote ?? '',
  ])
  const isResynced = resyncedIdentity === requestIdentity
  latestRequestIdentityRef.current = requestIdentity
  const requestKey = `${requestIdentity}|${isResynced ? '1' : '0'}|${attempt}`
  const [fetchState, setFetchState] = useState<PreviewFetchState>({ key: requestKey, status: 'loading' })
  const loading = fetchState.key !== requestKey || fetchState.status === 'loading'
  const result = fetchState.key === requestKey && fetchState.status === 'ready' ? fetchState.result : null
  const fetchError = fetchState.key === requestKey && fetchState.status === 'error' ? fetchState.error : null
  const error = resyncError?.key === requestIdentity ? resyncError.message : fetchError

  const effectiveRequest = useMemo<CitationPreviewRequest>(() => ({
    path,
    ...pickDefined({
      libraryId,
      workspaceId,
      quote,
      page,
      startLine,
      endLine,
      expectedSha256: isResynced ? undefined : expectedSha256,
    }),
  }), [endLine, expectedSha256, isResynced, libraryId, page, path, quote, startLine, workspaceId])

  useEffect(() => {
    mountedRef.current = true
    closedRef.current = false
    const dialog = dialogRef.current
    if (dialog !== null && !dialog.open) {
      if (typeof dialog.showModal === 'function') {
        dialog.showModal()
      } else {
        dialog.setAttribute('open', '')
      }
    }
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    setFetchState({ key: requestKey, status: 'loading' })
    void readCitationPreview(effectiveRequest, controller.signal)
      .then((next) => {
        if (!controller.signal.aborted && mountedRef.current) {
          setFetchState({ key: requestKey, status: 'ready', result: next })
        }
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted && mountedRef.current) {
          setFetchState({ key: requestKey, status: 'error', error: formatKnowledgeError(err, tRef.current) })
        }
      })
    return () => { controller.abort() }
  }, [effectiveRequest, readCitationPreview, requestKey])

  const emitClose = useCallback((): void => {
    if (closedRef.current) return
    closedRef.current = true
    onClose()
  }, [onClose])

  const handleClose = useCallback((): void => {
    const dialog = dialogRef.current
    if (dialog !== null && dialog.open) {
      if (typeof dialog.close === 'function') dialog.close()
      else dialog.removeAttribute('open')
    }
    emitClose()
  }, [emitClose])

  const handleResync = useCallback(async (): Promise<void> => {
    if (onResync === undefined || resyncing) return
    const capturedIdentity = requestIdentity
    setResyncing(true)
    setResyncError(null)
    try {
      await onResync()
      if (mountedRef.current) {
        setResyncedIdentity(capturedIdentity)
        setAttempt(value => value + 1)
      }
    } catch (err) {
      if (mountedRef.current) setResyncError({ key: capturedIdentity, message: formatKnowledgeError(err, tRef.current) })
    } finally {
      if (mountedRef.current) setResyncing(false)
    }
  }, [onResync, requestIdentity, resyncing])

  const handleResyncClick = useCallback((): void => {
    void handleResync()
  }, [handleResync])

  const trimmedTitle = title?.trim() ?? ''
  const displayName = trimmedTitle !== '' ? trimmedTitle : (path.split(/[\\/]+/u).at(-1) ?? path)
  const locationLabel = result !== null ? formatSourceLocation(result, t) : null
  const excerpt = result?.excerpt ?? ''
  const hs = result === null ? 0 : Math.max(0, Math.min(excerpt.length, result.highlightStart))
  const he = result === null ? 0 : Math.max(hs, Math.min(excerpt.length, result.highlightEnd))
  const hasHighlight = he > hs
  const addingToStudy = addingToStudyKey === requestIdentity
  const addedToStudy = addedToStudyKey === requestIdentity
  const currentAddToStudyError = addToStudyError?.key === requestIdentity ? addToStudyError.message : null
  const resolvedSessionId = sessionId !== undefined && sessionId.trim() !== '' ? sessionId.trim() : undefined

  const handleAddToStudy = useCallback((): void => {
    if (addingToStudy || typeof window === 'undefined' || typeof CustomEvent !== 'function') return
    const capturedIdentity = requestIdentity
    const seq = studyReqSeqRef.current + 1
    studyReqSeqRef.current = seq
    const topic = sliceClientUtf16Safe(displayName, CLIENT_STUDY_FIELD_LIMITS.topicMaxChars).trim() || path
    const trimmedQuote = quote?.trim() ?? ''
    const rawDetail = trimmedQuote !== '' ? trimmedQuote : (locationLabel ?? path)
    const detail = sliceClientUtf16Safe(
      rawDetail.replaceAll(/\s+/gu, ' '),
      CLIENT_STUDY_FIELD_LIMITS.detailMaxChars,
    ).trim()
    const sourceRef = sanitizeClientStudySourceRef({
      libraryId,
      workspaceId,
      path,
      page: result?.page ?? page,
      startLine: result?.startLine ?? startLine,
      expectedSha256: result?.currentSha256 ?? expectedSha256,
      title: trimmedTitle !== '' ? trimmedTitle : displayName,
    })
    let ackPromise: Promise<{ readonly ok: boolean; readonly error?: string }> | undefined
    const payload = pickDefined({
      sessionId: resolvedSessionId,
      kind: 'confused' as const,
      topic,
      detail,
      escapeHatch: true as const,
      sourceRef,
      onAck: (promise: Promise<{ readonly ok: boolean; readonly error?: string }>) => {
        ackPromise = promise
      },
    })
    const reactionEvent = new CustomEvent(AVENLO_EXPLAIN_REACTION_EVENT, {
      detail: payload,
      cancelable: true,
    })
    setAddToStudyError(prev => (prev?.key === capturedIdentity ? null : prev))
    window.dispatchEvent(reactionEvent)
    if (!reactionEvent.defaultPrevented || ackPromise === undefined) {
      setAddedToStudyKey(prev => (prev === capturedIdentity ? null : prev))
      setAddingToStudyKey(prev => (prev === capturedIdentity ? null : prev))
      setAddToStudyError({
        key: capturedIdentity,
        message: tRef.current('errorPrefix', { message: tRef.current('errorUnexpected') }),
      })
      return
    }
    setAddingToStudyKey(capturedIdentity)
    setAddedToStudyKey(prev => (prev === capturedIdentity ? null : prev))
    const isStale = (): boolean =>
      !mountedRef.current || studyReqSeqRef.current !== seq || latestRequestIdentityRef.current !== capturedIdentity
    void Promise.resolve(ackPromise)
      .then((ack) => {
        if (isStale()) return
        setAddingToStudyKey(prev => (prev === capturedIdentity ? null : prev))
        if (ack.ok) {
          setAddedToStudyKey(capturedIdentity)
          setAddToStudyError(prev => (prev?.key === capturedIdentity ? null : prev))
        } else {
          setAddedToStudyKey(prev => (prev === capturedIdentity ? null : prev))
          setAddToStudyError({
            key: capturedIdentity,
            message: formatKnowledgeError(new Error(ack.error ?? ''), tRef.current),
          })
        }
      })
      .catch((err: unknown) => {
        if (isStale()) return
        setAddingToStudyKey(prev => (prev === capturedIdentity ? null : prev))
        setAddedToStudyKey(prev => (prev === capturedIdentity ? null : prev))
        setAddToStudyError({
          key: capturedIdentity,
          message: formatKnowledgeError(err, tRef.current),
        })
      })
  }, [
    addingToStudy, displayName, expectedSha256, libraryId, locationLabel, page, path, quote,
    requestIdentity, resolvedSessionId, result, startLine, trimmedTitle, workspaceId,
  ])

  const handleAskExcerpt = useCallback((): void => {
    if (prefillDraft === undefined || resolvedSessionId === undefined || excerpt === '') return
    const snippet = sliceClientUtf16Safe(excerpt.replaceAll(/\s+/gu, ' ').trim(), CLIENT_STUDY_FIELD_LIMITS.quoteMaxChars)
    const draft = tRef.current('citationAskExcerptDraft', {
      path: displayName,
      location: locationLabel ?? '',
      snippet,
    })
    setAskError(null)
    void Promise.resolve(prefillDraft(resolvedSessionId, draft))
      .then(() => {
        if (mountedRef.current) handleClose()
      })
      .catch((err: unknown) => {
        if (mountedRef.current) setAskError(formatKnowledgeError(err, tRef.current))
      })
  }, [displayName, excerpt, handleClose, locationLabel, prefillDraft, resolvedSessionId])

  return (
    <dialog
      ref={dialogRef}
      className={css.citationDialog}
      aria-modal="true"
      aria-labelledby={titleId}
      data-avenlo-kb-citation-modal=""
      onClose={emitClose}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          handleClose()
        }
      }}
      onPointerDown={(event) => {
        backdropDownRef.current = event.target === dialogRef.current
      }}
      onClick={(event) => {
        const fromBackdrop = backdropDownRef.current
        backdropDownRef.current = false
        if (fromBackdrop && event.target === dialogRef.current) handleClose()
      }}
    >
      <div className={css.citationBody}>
        <div className={css.citationHeader}>
          <h3 id={titleId} className={css.citationTitle}>
            {t('citationPreviewTitle', { path: displayName })}
          </h3>
          <Button type="button" variant="ghost" size="sm" onClick={handleClose} data-avenlo-kb-citation-close="">
            {t('citationPreviewClose')}
          </Button>
        </div>

        <div className={css.citationMetaRow}>
          <code>{request.path}</code>
          {locationLabel !== null && (
            <span data-avenlo-kb-citation-location=""><Tag tone="neutral">{locationLabel}</Tag></span>
          )}
          {result !== null && !result.stale && excerpt !== '' && (
            <span className={css.citationVerifiedRow} data-avenlo-kb-verified-badge="">
              <StateDot state="done" size={8} />
              <span>{t('citationPreviewVerified')}</span>
            </span>
          )}
        </div>

        {loading && <p role="status" className={css.notice}>{t('citationPreviewLoading')}</p>}
        {error !== null && <p role="alert" className={css.error}>{error}</p>}

        {result !== null && result.stale && (
          <div className={css.citationStaleBanner} role="status" data-avenlo-kb-stale-badge="">
            <div className={css.citationMetaRow}>
              <Tag tone="warning">{t('citationPreviewStale')}</Tag>
            </div>
            {onResync !== undefined && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={resyncing}
                data-avenlo-kb-citation-resync=""
                onClick={handleResyncClick}
              >
                {t(resyncing ? 'citationPreviewResyncing' : 'citationPreviewResync')}
              </Button>
            )}
          </div>
        )}

        {result !== null && !loading && (
          excerpt === '' ? (
            <p className={css.notice} data-avenlo-kb-citation-unavailable="">{t('citationPreviewUnavailable')}</p>
          ) : (
            <>
              {!result.found && <p className={css.notice}>{t('citationPreviewNoMatch')}</p>}
              <pre className={css.citationExcerpt} data-avenlo-kb-citation-excerpt="">
                {hasHighlight ? (
                  <>
                    {excerpt.slice(0, hs)}
                    <mark className={css.searchMark} data-avenlo-kb-citation-mark="">{excerpt.slice(hs, he)}</mark>
                    {excerpt.slice(he)}
                  </>
                ) : excerpt}
              </pre>
            </>
          )
        )}

        {askError !== null && <p role="alert" className={css.error}>{askError}</p>}
        {currentAddToStudyError !== null && (
          <p role="alert" className={css.error} data-avenlo-kb-citation-add-study-error="">{currentAddToStudyError}</p>
        )}

        <div className={css.citationMetaRow} data-avenlo-kb-citation-footer="">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={addingToStudy}
            aria-busy={addingToStudy || undefined}
            data-avenlo-kb-citation-add-study=""
            data-avenlo-kb-citation-adding-study={addingToStudy ? '' : undefined}
            onClick={handleAddToStudy}
          >
            {t('citationAddToStudy')}
          </Button>
          {prefillDraft !== undefined && resolvedSessionId !== undefined && excerpt !== '' && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-avenlo-kb-citation-ask=""
              onClick={handleAskExcerpt}
            >
              {t('citationAskExcerpt')}
            </Button>
          )}
          {addedToStudy && !addingToStudy && currentAddToStudyError === null && (
            <span className={css.citationVerifiedRow} role="status" data-avenlo-kb-citation-added-study="">
              <StateDot state="done" size={8} />
              <span>{t('citationAddedToStudy')}</span>
            </span>
          )}
        </div>
      </div>
    </dialog>
  )
}
