/** Explicit file import into the selected workspace's knowledge index with drag-drop and per-file retry. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { JSX } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { KnowledgeUploadErrorCode } from '@deepseek-ai/dsh-avenlo-knowledge/types'
import css from './KnowledgeSettingsPage.module.css'
import { formatKnowledgeError, type KnowledgeUiKey } from './locales.ts'
import type { KnowledgeSettingsProps } from './KnowledgeSettingsPage.tsx'
import type { UploadWorkspaceFile, WorkspaceUploadResult } from './workspace-upload.ts'

const REJECTION_LABELS: Readonly<Record<string, KnowledgeUiKey | undefined>> = {
  'knowledge/name-conflict': 'uploadNameConflict',
  'knowledge/version-conflict': 'fileVersionConflict',
  'knowledge/invalid-name': 'uploadInvalidName',
  'knowledge/unsupported-format': 'uploadUnsupported',
  'knowledge/file-too-large': 'uploadTooLarge',
  'knowledge/empty-file': 'uploadEmptyFile',
  'knowledge/workspace-unavailable': 'uploadWorkspaceUnavailable',
  'knowledge/upload-cancelled': 'uploadStopped',
  'knowledge/access-denied': 'uploadAccessDenied',
  'knowledge/request-rejected': 'uploadRequestRejected',
  'knowledge/upload-failed': 'uploadFailed',
  'knowledge/ragflow-unavailable': 'ragflowUnavailable',
} satisfies Record<KnowledgeUploadErrorCode | 'knowledge/access-denied' | 'knowledge/request-rejected', KnowledgeUiKey>

const NON_RETRYABLE_OUTCOMES = new Set<KnowledgeUiKey>([
  'uploadIndexed',
  'uploadPartialOcr',
  'uploadOcrRequired',
  'uploadRagflowQueued',
])

interface Outcome {
  readonly path: string
  readonly messageKey: KnowledgeUiKey
  readonly bailianEmbeddingFailed?: true
  readonly overwriteLookupError?: string
  readonly retryFile?: File
  readonly overwrite?: {
    readonly file: File
    readonly sha256: string
    readonly revisionId: string
  }
}

function isAbortError(error: unknown): boolean {
  return (error instanceof DOMException || error instanceof Error) && error.name === 'AbortError'
}

function attachRetryIfFailed(base: Omit<Outcome, 'retryFile'>, file: File): Outcome {
  if (NON_RETRYABLE_OUTCOMES.has(base.messageKey)) return base
  return { ...base, retryFile: file }
}

function describeOutcome(
  result: WorkspaceUploadResult,
  file: File,
  existingRevision?: { readonly sha256: string; readonly revisionId: string },
): Outcome {
  if (result.kind === 'rejected') {
    const messageKey = Object.hasOwn(REJECTION_LABELS, result.code) ? REJECTION_LABELS[result.code] : undefined
    if (result.code === 'knowledge/name-conflict' && existingRevision !== undefined) {
      return {
        path: file.name,
        messageKey: 'uploadNameConflict',
        overwrite: { file, sha256: existingRevision.sha256, revisionId: existingRevision.revisionId },
      }
    }
    return attachRetryIfFailed({ path: file.name, messageKey: messageKey ?? 'uploadUnconfirmed' }, file)
  }
  const { path, fileStatus } = result
  switch (result.ragflowState) {
    case 'upload_failed': return attachRetryIfFailed({ path, messageKey: 'uploadRagflowUploadFailed' }, file)
    case 'parse_not_started': return attachRetryIfFailed({ path, messageKey: 'uploadRagflowParseFailed' }, file)
    case 'name_conflict': return attachRetryIfFailed({ path, messageKey: 'uploadRagflowConflict' }, file)
    case 'submitted':
      if (fileStatus === null) return { path, messageKey: 'uploadRagflowQueued' }
      break
    case undefined: break
  }
  switch (fileStatus) {
    case 'indexed': return {
      path,
      messageKey: result.partialOcr === true ? 'uploadPartialOcr' : 'uploadIndexed',
      ...(result.bailianEmbeddingFailed === true ? { bailianEmbeddingFailed: true } : {}),
    }
    case 'ocr_required': return { path, messageKey: 'uploadOcrRequired' }
    case 'pending':
    case 'processing': return { path, messageKey: 'uploadRagflowQueued' }
    case 'cancelled': return attachRetryIfFailed({ path, messageKey: 'fileCancelled' }, file)
    case null: return attachRetryIfFailed({ path, messageKey: 'uploadIndexUnconfirmed' }, file)
    case 'error':
    case 'unsupported':
    case 'oversize': return attachRetryIfFailed({ path, messageKey: 'uploadFileNotIndexed' }, file)
  }
}

/**
 * Upload files sequentially via file picker or accessible drag-and-drop, retaining failed `File` references for in-place retry
 * and offering inline version overwrite on name conflicts when current revision identity is known.
 * @param props - Selected workspace or library, upload action, localized translator, and callback to reload authoritative index views.
 * @returns Localized upload controls, accessible drop zone, and per-file outcomes with retry/overwrite buttons.
 */
export function KnowledgeUpload({
  workspaceId, libraryId, uploadWorkspaceFile, resolveExistingFile, onSettled, t,
}: {
  readonly workspaceId: Parameters<UploadWorkspaceFile>[0]
  readonly libraryId?: string
  readonly uploadWorkspaceFile: UploadWorkspaceFile
  readonly resolveExistingFile?: (
    fileName: string,
    signal: AbortSignal,
  ) => Promise<{ readonly sha256: string; readonly revisionId: string } | undefined>
    | { readonly sha256: string; readonly revisionId: string }
    | undefined
  readonly onSettled: () => void
  readonly t: KnowledgeSettingsProps['t']
}): JSX.Element {
  const picker = useRef<HTMLInputElement>(null)
  const active = useRef<AbortController | undefined>(undefined)
  const [current, setCurrent] = useState<{ name: string; position: number; total: number; bytes: number } | null>(null)
  const [loaded, setLoaded] = useState<number | undefined>(undefined)
  const [outcomes, setOutcomes] = useState<readonly Outcome[]>([])
  const [stopped, setStopped] = useState(false)
  const [dragging, setDragging] = useState(false)

  useEffect(() => () => {
    active.current?.abort()
    active.current = undefined
  }, [])

  const runSingleFileUpload = useCallback(async (
    file: File,
    signal: AbortSignal,
    expected?: { readonly sha256: string; readonly revisionId: string },
  ): Promise<Outcome> => {
    try {
      const onProgress = ({ loaded: nextLoaded }: { readonly loaded: number }) => {
        if (!signal.aborted) setLoaded(nextLoaded)
      }
      const result = libraryId === undefined
        ? expected === undefined
          ? await uploadWorkspaceFile(workspaceId, file, signal, onProgress)
          : await uploadWorkspaceFile(workspaceId, file, signal, onProgress, expected)
        : await uploadWorkspaceFile(workspaceId, file, signal, onProgress, expected, libraryId)
      let existingRevision: { readonly sha256: string; readonly revisionId: string } | undefined
      let overwriteLookupError: string | undefined
      if (expected === undefined && result.kind === 'rejected' && result.code === 'knowledge/name-conflict' && resolveExistingFile !== undefined) {
        try {
          existingRevision = await Promise.resolve(resolveExistingFile(file.name, signal))
        } catch (lookupError: unknown) {
          if (signal.aborted || isAbortError(lookupError)) {
            return { path: file.name, messageKey: 'uploadStopped' }
          }
          console.warn('[ui-avenlo-knowledge] failed to resolve existing file revision:', lookupError)
          overwriteLookupError = formatKnowledgeError(lookupError, t)
        }
      }
      const outcome = describeOutcome(result, file, existingRevision)
      return overwriteLookupError === undefined ? outcome : { ...outcome, overwriteLookupError }
    } catch {
      // The carrier may lose the reply after the Host saved the original; retain File for explicit user retry.
      return { path: file.name, messageKey: 'uploadUnconfirmed', retryFile: file }
    }
  }, [libraryId, resolveExistingFile, t, uploadWorkspaceFile, workspaceId])

  async function upload(files: readonly File[]): Promise<void> {
    if (files.length === 0 || active.current !== undefined) return
    const request = new AbortController()
    active.current = request
    const { signal } = request
    const stillUploading = () => !signal.aborted
    setOutcomes([])
    setStopped(false)
    try {
      for (const [index, file] of files.entries()) {
        if (!stillUploading()) break
        setCurrent({ name: file.name, position: index + 1, total: files.length, bytes: file.size })
        setLoaded(undefined)
        const outcome = await runSingleFileUpload(file, signal)
        if (stillUploading()) setOutcomes(previous => [...previous, outcome])
      }
    } finally {
      if (active.current === request) {
        active.current = undefined
        setCurrent(null)
        setStopped(signal.aborted)
        onSettled()
      }
    }
  }

  const retrySingle = useCallback(async (
    targetIndex: number,
    file: File,
    expected?: { readonly sha256: string; readonly revisionId: string },
  ): Promise<void> => {
    if (active.current !== undefined) return
    const request = new AbortController()
    active.current = request
    const { signal } = request
    setStopped(false)
    setCurrent({ name: file.name, position: 1, total: 1, bytes: file.size })
    setLoaded(undefined)
    try {
      const nextOutcome = await runSingleFileUpload(file, signal, expected)
      if (!signal.aborted) {
        setOutcomes(previous => previous.map((item, idx) => (idx === targetIndex ? nextOutcome : item)))
      }
    } finally {
      if (active.current === request) {
        active.current = undefined
        setCurrent(null)
        setStopped(signal.aborted)
        onSettled()
      }
    }
  }, [onSettled, runSingleFileUpload])

  const openPicker = useCallback(() => { picker.current?.click() }, [])
  const stopUpload = useCallback(() => { active.current?.abort() }, [])

  return (
    <section className={css.card} aria-label={t('uploadTitle')}>
      <div className={css.cardHeader}>
        <h3>{t('uploadTitle')}</h3>
        <input
          ref={picker}
          hidden
          type="file"
          multiple
          aria-label={t('uploadButton')}
          onChange={(event) => {
            const input = event.currentTarget
            const files = Array.from(input.files ?? [])
            input.value = ''
            void upload(files)
          }}
        />
        {current === null ? (
          <Button variant="primary" size="sm" onClick={openPicker}>{t('uploadButton')}</Button>
        ) : (
          <Button variant="outline" size="sm" onClick={stopUpload}>{t('uploadStop')}</Button>
        )}
      </div>
      <button
        type="button"
        className={dragging ? `${css.dropZone} ${css.dropZoneActive}` : css.dropZone}
        disabled={current !== null}
        onClick={() => { picker.current?.click() }}
        onDragEnter={(event) => {
          event.preventDefault()
          if (current === null) setDragging(true)
        }}
        onDragOver={(event) => {
          event.preventDefault()
          if (current === null) setDragging(true)
        }}
        onDragLeave={(event) => {
          event.preventDefault()
          const related = event.relatedTarget
          if (!(related instanceof Node) || !event.currentTarget.contains(related)) {
            setDragging(false)
          }
        }}
        onDrop={(event) => {
          event.preventDefault()
          setDragging(false)
          if (current !== null) return
          const files = Array.from(event.dataTransfer.files)
          void upload(files)
        }}
      >
        <span className={css.dropZoneBadge} aria-hidden="true">
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <path d="M8 10.5V2.75" />
            <path d="M4.75 5.75L8 2.5L11.25 5.75" />
            <path d="M2.75 11.25V12.25C2.75 12.8 3.2 13.25 3.75 13.25H12.25C12.8 13.25 13.25 12.8 13.25 12.25V11.25" />
          </svg>
        </span>
        <span className={css.dropZoneTitle}>{t('uploadDropHint')}</span>
      </button>
      <p className={css.uploadMeta}>{t('uploadHelp')}</p>
      {current !== null && (
        <div className={css.progressWrap}>
          <p role="status" className={css.hint}>{t(loaded !== undefined && loaded >= current.bytes ? 'uploadIndexing' : 'uploadInProgress', {
            name: current.name, position: current.position, total: current.total,
          })}</p>
          {current.bytes > 0 && <progress className={css.uploadProgress} aria-label={t('uploadProgress')} max={current.bytes} value={loaded} />}
        </div>
      )}
      {stopped && <p role="status" className={css.hint}>{t('uploadStopped')}</p>}
      {outcomes.length > 0 && (
        <ul className={css.fileList} aria-label={t('uploadResults')} aria-live="polite">
          {outcomes.map((outcome, index) => (
            <UploadOutcomeRow
              key={`${index}:${outcome.path}`}
              outcome={outcome}
              index={index}
              disabled={current !== null}
              onRetry={retrySingle}
              t={t}
            />
          ))}
        </ul>
      )}
    </section>
  )
}

function UploadOutcomeRow({
  outcome,
  index,
  disabled,
  onRetry,
  t,
}: {
  readonly outcome: Outcome
  readonly index: number
  readonly disabled: boolean
  readonly onRetry: (
    targetIndex: number,
    file: File,
    expected?: { readonly sha256: string; readonly revisionId: string },
  ) => Promise<void>
  readonly t: KnowledgeSettingsProps['t']
}): JSX.Element {
  const { path, messageKey, bailianEmbeddingFailed, overwriteLookupError, retryFile, overwrite } = outcome
  const handleOverwrite = useCallback(() => {
    if (overwrite !== undefined) {
      void onRetry(index, overwrite.file, { sha256: overwrite.sha256, revisionId: overwrite.revisionId })
    }
  }, [index, onRetry, overwrite])
  const handleRetry = useCallback(() => {
    if (retryFile !== undefined) {
      void onRetry(index, retryFile)
    }
  }, [index, onRetry, retryFile])

  return (
    <li>
      <code>{path}</code>
      <p className={css.hint}>{t(messageKey)}</p>
      {bailianEmbeddingFailed === true && <p className={css.error}>{t('embeddingBailianFailed')}</p>}
      {overwriteLookupError !== undefined && <p role="alert" className={css.error}>{overwriteLookupError}</p>}
      {(retryFile !== undefined || overwrite !== undefined) && (
        <div className={css.itemActions}>
          {overwrite !== undefined && (
            <Button variant="outline" size="sm" disabled={disabled} onClick={handleOverwrite}>
              {t('uploadOverwriteButton')}
            </Button>
          )}
          {retryFile !== undefined && (
            <Button variant="outline" size="sm" disabled={disabled} onClick={handleRetry}>
              {t('uploadRetryFile')}
            </Button>
          )}
        </div>
      )}
    </li>
  )
}
