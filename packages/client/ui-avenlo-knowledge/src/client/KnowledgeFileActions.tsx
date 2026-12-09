/** Update or remove the observed version of an imported workspace file. */
import { useEffect, useRef, useState, type JSX } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import css from './KnowledgeSettingsPage.module.css'
import type { KnowledgeUiKey } from './locales.ts'
import type { KnowledgeSettingsProps } from './KnowledgeSettingsPage.tsx'
import type { KnowledgeLibraryActions, KnowledgeSettingsInjected } from './remote.ts'
import type { UploadWorkspaceFile } from './workspace-upload.ts'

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
  const selectedRevision = useRef<Revision>()
  const active = useRef<AbortController>()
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

  async function run(operation: FileOperation): Promise<void> {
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
  }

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
        onClick={() => { selectedRevision.current = { sha256, revisionId }; picker.current?.click() }}>{t('fileUpdate')}</Button>
      {removable && !confirm &&
        <Button variant="outline" size="sm" className={css.dangerButton} disabled={pending !== undefined}
          onClick={() => { setConfirm({ sha256, revisionId }) }}>{t('fileRemove')}</Button>}
    </div>
    {confirm && <div className={css.confirmPrompt}>
      <p className={css.hint}>{t('fileRemovePrompt', { name })}</p>
      <div className={css.actions}>
        <Button variant="outline" size="sm" className={css.dangerButton} onClick={() => { void run({ kind: 'remove', ...confirm }) }}>{t('fileRemoveConfirm')}</Button>
        <Button variant="ghost" size="sm" onClick={() => { setConfirm(undefined) }}>{t('fileRemoveCancel')}</Button>
      </div>
    </div>}
    {pending !== undefined && <p role="status" className={css.hint}>{t(pending)}</p>}
    {feedback !== undefined && <div className={css.feedback}>
      <p role={feedback.error ? 'alert' : 'status'} className={feedback.error ? css.error : css.hint}>{t(feedback.messageKey)}</p>
      {feedback.retry !== undefined && pending === undefined && !confirm &&
        <Button variant="outline" size="sm" onClick={() => {
          if (feedback.retry?.kind === 'remove') setConfirm(feedback.retry)
          if (feedback.retry?.kind === 'update') void run(feedback.retry)
        }}>{t(feedback.retry.kind === 'update' ? 'fileUpdateRetry' : 'fileRemoveRetry')}</Button>}
    </div>}
  </div>
}
