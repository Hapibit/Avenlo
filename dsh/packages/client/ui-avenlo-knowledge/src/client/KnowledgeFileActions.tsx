/** Update or remove the observed version of an imported workspace file. */
import { useCallback, useEffect, useRef, useState, type JSX, type ReactNode } from 'react'
import type { KnowledgeFileDetail, KnowledgeFilePage } from '@deepseek-ai/dsh-avenlo-knowledge/types'
import { Button, StateDot, Tag, fileSizeText, type StateDotState } from '@deepseek-ai/dsh-client-ui-primitives/client'
import css from './KnowledgeSettingsPage.module.css'
import { KNOWLEDGE_REVISION_ID } from './knowledge-citation.ts'
import { formatKnowledgeError, type KnowledgeUiKey } from './locales.ts'
import type { KnowledgeSettingsProps } from './KnowledgeSettingsPage.tsx'
import type { KnowledgeLibraryActions, KnowledgeSettingsInjected } from './remote.ts'
import type { UploadWorkspaceFile } from './workspace-upload.ts'

const FILE_LIST_PAGE_SIZE = 25
const CONFLICT_SCAN_PAGE_SIZE = 100
const CONFLICT_SCAN_MAX_PAGES = 20

const FILE_STATUS_LABEL: Record<KnowledgeFileDetail['status'], KnowledgeUiKey> = {
  indexed: 'fileIndexed',
  error: 'fileError',
  unsupported: 'fileUnsupported',
  oversize: 'fileOversize',
  ocr_required: 'fileOcrRequired',
  pending: 'filePending',
  processing: 'fileProcessing',
  cancelled: 'fileCancelled',
}

const FILE_STATUS_DOT: Record<KnowledgeFileDetail['status'], StateDotState> = {
  indexed: 'done',
  error: 'error',
  unsupported: 'error',
  oversize: 'error',
  ocr_required: 'warning',
  pending: 'ongoing',
  processing: 'ongoing',
  cancelled: 'warning',
}

function resolveExistingRevision(
  items: readonly KnowledgeFileDetail[],
  fileName: string,
): { readonly sha256: string; readonly revisionId: string } | undefined {
  const matched = items.find(item => (item.path.split('/').at(-1) ?? item.path) === fileName || item.path === fileName)
  if (matched?.sha256 === undefined || !/^[a-f0-9]{64}$/u.test(matched.sha256)) return undefined
  if (matched.revisionId === undefined || !KNOWLEDGE_REVISION_ID.test(matched.revisionId)) return undefined
  return { sha256: matched.sha256, revisionId: matched.revisionId }
}

/** Locate the existing file SHA-256 and revision across paginated file listings before uploading replacements. */
export async function findExistingRevisionAcrossPages(
  loadedItems: readonly KnowledgeFileDetail[],
  loadFiles: (offset: number, limit: number, signal: AbortSignal) => Promise<KnowledgeFilePage>,
  fileName: string,
  signal: AbortSignal,
): Promise<{ readonly sha256: string; readonly revisionId: string } | undefined> {
  const fromCurrentPage = resolveExistingRevision(loadedItems, fileName)
  if (fromCurrentPage !== undefined) return fromCurrentPage
  let offset = 0
  for (let pageIndex = 0; pageIndex < CONFLICT_SCAN_MAX_PAGES; pageIndex += 1) {
    signal.throwIfAborted()
    const page = await loadFiles(offset, CONFLICT_SCAN_PAGE_SIZE, signal)
    const found = resolveExistingRevision(page.items, fileName)
    if (found !== undefined) return found
    offset += page.items.length
    if (page.items.length === 0 || offset >= page.total) break
  }
  return undefined
}

type Revision = { readonly sha256: string; readonly revisionId: string }
type FileOperation = ({ readonly kind: 'update'; readonly file: File } | { readonly kind: 'remove' }) & Revision
type Feedback = { readonly messageKey: KnowledgeUiKey; readonly retry?: FileOperation; readonly error?: true }

/**
 * Show operations tied to the SHA of the displayed file row.
 * @param props - Workspace or library identity, displayed original identity, remote operations, and locale.
 * @returns File actions and pending or failed operation feedback.
 */
export function KnowledgeFileActions({
  workspaceId, libraryId, path, sha256, revisionId, uploadWorkspaceFile, removeWorkspaceOriginal, removeLibraryOriginal, onSettled, t,
}: {
  readonly workspaceId: Parameters<UploadWorkspaceFile>[0]
  readonly libraryId?: string
  readonly path: string
  readonly sha256: string
  readonly revisionId: string
  readonly uploadWorkspaceFile: UploadWorkspaceFile
  readonly removeWorkspaceOriginal?: KnowledgeSettingsInjected['removeWorkspaceOriginal']
  readonly removeLibraryOriginal?: KnowledgeLibraryActions['removeLibraryOriginal']
  readonly onSettled: () => void
  readonly t: KnowledgeSettingsProps['t']
}): JSX.Element {
  const name = path.split('/').at(-1) ?? path
  const picker = useRef<HTMLInputElement>(null)
  const selectedRevision = useRef<Revision | undefined>(undefined)
  const active = useRef<AbortController | undefined>(undefined)
  const mountedRef = useRef(true)
  const [pending, setPending] = useState<KnowledgeUiKey>()
  const [confirm, setConfirm] = useState<Revision>()
  const [feedback, setFeedback] = useState<Feedback>()
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      active.current?.abort()
      active.current = undefined
    }
  }, [])

  const run = useCallback(async (operation: FileOperation): Promise<void> => {
    if (active.current !== undefined) return
    if (operation.kind === 'update' && operation.file.name !== name) {
      setFeedback({ error: true, messageKey: 'fileWrongReplacementName' })
      return
    }
    const request = new AbortController()
    active.current = request
    setConfirm(undefined)
    setFeedback(undefined)
    setPending(operation.kind === 'update' ? 'fileUpdating' : 'fileRemoving')

    function fail(code?: string): void {
      if (request.signal.aborted) return
      switch (code) {
        case 'knowledge/version-conflict':
          setFeedback({ error: true, messageKey: 'fileVersionConflict' })
          onSettled()
          return
        case 'knowledge/access-denied':
        case 'knowledge/workspace-unavailable':
          setFeedback({ error: true, messageKey: 'uploadAccessDenied' })
          onSettled()
          return
        case 'knowledge/file-too-large':
        case 'knowledge/empty-file':
        case 'knowledge/unsupported-format':
          setFeedback({ error: true, messageKey: code === 'knowledge/file-too-large' ? 'uploadTooLarge'
            : code === 'knowledge/empty-file' ? 'uploadEmptyFile' : 'uploadUnsupported' })
          return
        default:
          setFeedback({ error: true, messageKey: operation.kind === 'update' ? 'fileUpdateFailed' : 'fileRemoveFailed', retry: operation })
      }
    }

    try {
      if (operation.kind === 'update') {
        const onProgress = (progress: { readonly loaded: number }) => {
          if (!request.signal.aborted && progress.loaded >= operation.file.size) setPending('fileUpdateIndexing')
        }
        const expectedRevision = { sha256: operation.sha256, revisionId: operation.revisionId }
        const result = libraryId === undefined
          ? await uploadWorkspaceFile(workspaceId, operation.file, request.signal, onProgress, expectedRevision)
          : await uploadWorkspaceFile(workspaceId, operation.file, request.signal, onProgress, expectedRevision, libraryId)
        if (request.signal.aborted) return
        if (result.kind === 'rejected') {
          fail(result.code)
          return
        }
        if (result.fileStatus === 'error' || result.fileStatus === 'oversize' || result.fileStatus === 'unsupported'
          || result.fileStatus === 'cancelled') {
          fail()
        } else {
          const messageKey = result.fileStatus === 'indexed' ? 'fileUpdateDone' : result.fileStatus === 'ocr_required' ? 'uploadOcrRequired'
            : result.fileStatus === null ? 'uploadIndexUnconfirmed' : 'fileUpdateQueued'
          setFeedback({ messageKey })
        }
      } else if (libraryId !== undefined && removeLibraryOriginal !== undefined) {
        await removeLibraryOriginal(libraryId, path, operation.sha256, operation.revisionId, request.signal)
        if (request.signal.aborted) return
        setFeedback({ messageKey: 'fileRemoveDone' })
      } else {
        if (removeWorkspaceOriginal === undefined) return
        await removeWorkspaceOriginal(workspaceId, path, operation.sha256, operation.revisionId, request.signal)
        if (request.signal.aborted) return
        setFeedback({ messageKey: 'fileRemoveDone' })
      }
      onSettled()
    } catch (error) {
      fail(typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : undefined)
    } finally {
      if (active.current === request) {
        active.current = undefined
        if (mountedRef.current) {
          setPending(undefined)
        }
      }
    }
  }, [libraryId, name, onSettled, path, removeLibraryOriginal, removeWorkspaceOriginal, uploadWorkspaceFile, workspaceId])

  const handleUpdateClick = useCallback(() => {
    selectedRevision.current = { sha256, revisionId }
    picker.current?.click()
  }, [revisionId, sha256])
  const handleRemoveClick = useCallback(() => { setConfirm({ sha256, revisionId }) }, [revisionId, sha256])
  const handleConfirmRemove = useCallback(() => {
    if (confirm !== undefined) void run({ kind: 'remove', ...confirm })
  }, [confirm, run])
  const handleCancelRemove = useCallback(() => { setConfirm(undefined) }, [])
  const handleRetryClick = useCallback(() => {
    if (feedback?.retry?.kind === 'remove') setConfirm(feedback.retry)
    if (feedback?.retry?.kind === 'update') void run(feedback.retry)
  }, [feedback, run])

  const removable = (libraryId !== undefined && removeLibraryOriginal !== undefined) || removeWorkspaceOriginal !== undefined

  return <div>
    <div className={css.itemActions}>
      <input ref={picker} type="file" accept={name.includes('.') ? name.slice(name.lastIndexOf('.')) : undefined} hidden aria-label={t('fileUpdatePicker', { name })}
        onChange={(event) => {
          const file = event.currentTarget.files?.[0]
          event.currentTarget.value = ''
          const revision = selectedRevision.current ?? { sha256, revisionId }
          selectedRevision.current = undefined
          if (file !== undefined) void run({ kind: 'update', file, ...revision })
        }} />
      <Button variant="outline" size="sm" disabled={pending !== undefined || confirm !== undefined}
        onClick={handleUpdateClick}>{t('fileUpdate')}</Button>
      {removable && !confirm &&
        <Button variant="outline" size="sm" className={css.dangerButton} disabled={pending !== undefined}
          onClick={handleRemoveClick}>{t('fileRemove')}</Button>}
    </div>
    {confirm && <div className={css.confirmPrompt}>
      <p className={css.hint}>{t('fileRemovePrompt', { name })}</p>
      <div className={css.actions}>
        <Button variant="outline" size="sm" className={css.dangerButton} onClick={handleConfirmRemove}>{t('fileRemoveConfirm')}</Button>
        <Button variant="ghost" size="sm" onClick={handleCancelRemove}>{t('fileRemoveCancel')}</Button>
      </div>
    </div>}
    {pending !== undefined && <p role="status" className={css.hint}>{t(pending)}</p>}
    {feedback !== undefined && <div className={css.feedback}>
      <p role={feedback.error ? 'alert' : 'status'} className={feedback.error ? css.error : css.hint}>{t(feedback.messageKey)}</p>
      {feedback.retry !== undefined && pending === undefined && !confirm &&
        <Button variant="outline" size="sm" onClick={handleRetryClick}>{t(feedback.retry.kind === 'update' ? 'fileUpdateRetry' : 'fileRemoveRetry')}</Button>}
    </div>}
  </div>
}

/** Paginated file list disclosure extracted from {@link KnowledgeSettingsPage} to keep section files focused. */
export function FileDetails({
  workspaceId, libraryId, loadFiles, revision, embeddingAuthorized, onItemsLoaded, actions, t,
}: {
  readonly workspaceId: Parameters<UploadWorkspaceFile>[0]
  readonly libraryId?: string
  readonly loadFiles: (offset: number, limit: number, signal: AbortSignal) => Promise<KnowledgeFilePage>
  readonly revision: string
  readonly embeddingAuthorized: boolean
  readonly onItemsLoaded?: (items: readonly KnowledgeFileDetail[]) => void
  readonly actions: {
    readonly uploadWorkspaceFile: UploadWorkspaceFile
    readonly removeWorkspaceOriginal?: KnowledgeSettingsInjected['removeWorkspaceOriginal']
    readonly removeLibraryOriginal?: KnowledgeLibraryActions['removeLibraryOriginal']
    readonly onSettled: () => void
  } | undefined
  readonly t: KnowledgeSettingsProps['t']
}): JSX.Element | null {
  const [offset, setOffset] = useState(0)
  const [loaded, setLoaded] = useState<KnowledgeFilePage | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [refresh, setRefresh] = useState(0)
  const onItemsLoadedRef = useRef(onItemsLoaded)
  onItemsLoadedRef.current = onItemsLoaded
  const page = loaded?.offset === offset ? loaded : null

  useEffect(() => {
    const request = new AbortController()
    setLoading(true)
    void (async () => {
      try {
        const result = await loadFiles(offset, FILE_LIST_PAGE_SIZE, request.signal)
        if (!request.signal.aborted) {
          setFailed(null)
          if (result.items.length === 0 && offset > 0 && result.total > 0) {
            const prevOffset = Math.max(0, Math.floor((result.total - 1) / FILE_LIST_PAGE_SIZE) * FILE_LIST_PAGE_SIZE)
            if (prevOffset !== offset) {
              setLoaded(null)
              setOffset(prevOffset)
              return
            }
          }
          setLoaded(result)
          onItemsLoadedRef.current?.(result.items)
        }
      } catch (error) {
        if (!request.signal.aborted) setFailed(formatKnowledgeError(error, t))
      } finally {
        if (!request.signal.aborted) setLoading(false)
      }
    })()
    return () => { request.abort() }
  }, [loadFiles, offset, refresh, revision, t])

  const moveTo = useCallback((nextOffset: number): void => {
    setFailed(null)
    setLoaded(null)
    setOffset(nextOffset)
  }, [])
  const handleRetryLoad = useCallback(() => {
    setFailed(null)
    setRefresh(value => value + 1)
  }, [])
  const dismissFailed = useCallback(() => { setFailed(null) }, [])
  const handleRefreshFiles = useCallback(() => { setRefresh(value => value + 1) }, [])
  const handlePreviousPage = useCallback(() => { moveTo(offset - FILE_LIST_PAGE_SIZE) }, [moveTo, offset])
  const handleNextPage = useCallback(() => { moveTo(offset + FILE_LIST_PAGE_SIZE) }, [moveTo, offset])
  const missingVectorCount = !embeddingAuthorized || page === null
    ? 0
    : page.items.filter(item => item.status === 'indexed' && item.embeddingModelKey === undefined).length

  if (page?.total === 0 && !page.undocumentedOversizedCount && failed === null && !loading) return null

  return (
    <details className={css.disclosure} aria-label={t('fileDetails')}>
      <summary>
        {t('fileDetails')}
        {page !== null && page.total > 0 && <span className={css.fileCount}>{page.total}</span>}
        {failed !== null && <StateDot state="error" size={8} />}
        {missingVectorCount > 0 && <StateDot state="warning" size={8} />}
      </summary>
      {failed !== null ? (
        <div className={css.feedback}>
          <p role="alert" className={css.error}>{failed}</p>
          <div className={css.actions}>
            <Button variant="outline" size="sm" onClick={handleRetryLoad}>{t('retryStatus')}</Button>
            {page !== null && (
              <Button variant="ghost" size="sm" onClick={dismissFailed}>{t('dismissError')}</Button>
            )}
          </div>
        </div>
      ) : page === null && (
        loading ? (
          <p role="status" className={css.hint}>{t('loadingFiles')}</p>
        ) : (
          <div className={css.actions}>
            <Button variant="outline" size="sm" onClick={handleRefreshFiles}>{t('retryStatus')}</Button>
          </div>
        )
      )}
      {page !== null && (
        <>
          {page.undocumentedOversizedCount > 0 && (
            <p className={css.hint}>{t('legacyOversizeNotice', { count: page.undocumentedOversizedCount })}</p>
          )}
          {missingVectorCount > 0 && (
            <p role="status" className={css.warningCallout}>{t('embeddingBackfillHint', { count: missingVectorCount })}</p>
          )}
          {page.total === 0 ? <p className={css.emptyWell}>{t('noFileDetails')}</p> : (
            <>
              <ul className={css.fileList}>
                {page.items.map(file => <FileDetail key={`${file.libraryId ?? ''}:${file.ragflowDocumentId ?? file.path}`} file={file} t={t}>
                  {actions !== undefined && file.sha256 !== undefined && /^[a-f0-9]{64}$/u.test(file.sha256)
                    && file.revisionId !== undefined && KNOWLEDGE_REVISION_ID.test(file.revisionId) &&
                    <KnowledgeFileActions workspaceId={workspaceId}
                      {...(libraryId === undefined ? {} : { libraryId })}
                      path={file.path} sha256={file.sha256}
                      revisionId={file.revisionId} t={t} {...actions} />}
                </FileDetail>)}
              </ul>
              {page.total > FILE_LIST_PAGE_SIZE && (
                <div className={css.pagination}>
                  <Button variant="outline" size="sm" disabled={offset === 0} onClick={handlePreviousPage}>
                    {t('previousPage')}
                  </Button>
                  <span role="status" className={css.hint}>{t('fileRange', {
                    start: offset + 1, end: Math.min(offset + FILE_LIST_PAGE_SIZE, page.total), total: page.total,
                  })}</span>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={offset + FILE_LIST_PAGE_SIZE >= page.total}
                    onClick={handleNextPage}
                  >
                    {t('nextPage')}
                  </Button>
                </div>
              )}
            </>
          )}
        </>
      )}
    </details>
  )
}

function FileDetail({ file, t, children }: {
  readonly file: KnowledgeFileDetail
  readonly t: KnowledgeSettingsProps['t']
  readonly children?: ReactNode
}): JSX.Element {
  return (
    <li>
      <code>{file.path}</code>
      <div className={css.fileStatusRow}>
        <StateDot state={FILE_STATUS_DOT[file.status]} size={8} />
        <p className={css.hint}>{[t(FILE_STATUS_LABEL[file.status]), fileSizeText(file.size),
          ...(file.status === 'indexed' ? [t('fileChunks', { count: file.chunkCount })] : [])].join(' · ')}</p>
      </div>
      {(file.status === 'indexed' || file.libraryName !== undefined) && (
        <div className={css.actions}>
          {file.libraryName !== undefined && (
            <Tag tone="neutral" className={css.statusTag}>{t('libraryBadge', { name: file.libraryName })}</Tag>
          )}
          {file.status === 'indexed' && (
            <Tag tone={file.embeddingModelKey !== undefined ? 'success' : 'neutral'} className={css.statusTag}>
              {t(file.embeddingModelKey !== undefined ? 'fileVectorized' : 'fileLexicalOnly')}
            </Tag>
          )}
        </div>
      )}
      {file.diagnostic !== undefined && <p className={css.hint}>{file.diagnostic}</p>}
      {file.blankPages !== undefined && file.blankPages.length > 0
        ? <p className={css.hint}>{t('blankPages', { pages: file.blankPages.join(', ') })}</p>
        : file.status === 'ocr_required' && <p className={css.hint}>{t('blankPagesUnrecorded')}</p>}
      {children}
    </li>
  )
}
