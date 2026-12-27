/** Read-only workspace knowledge status capsule and lightweight popover mounted in the Session header utilities. */
import { lazy, Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type * as React from 'react'
import { createPortal } from 'react-dom'
import type { WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { KnowledgeLocalPdfOcrStatus, KnowledgeStatus, WorkspaceLibraryBinding } from '@deepseek-ai/dsh-avenlo-knowledge/types'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import {
  isImeComposing,
  pickDefined,
  useAbortableResource,
  useAnchoredPosition,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { Button, IconCloseOutlineRegular, IconPlanOutlineRegular, useDismissOnOutsidePointer } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { EmbeddingSettingsState } from './embedding-settings.ts'
import css from './KnowledgeEntry.module.css'
import { KnowledgeFileRows } from './KnowledgeFileRows.tsx'
const LazyKnowledgeIndexSearch = lazy(() => import('./KnowledgeIndexSearch.tsx').then(m => ({ default: m.KnowledgeIndexSearch })))
import { formatKnowledgeError, type KnowledgeUiKey, type NS } from './locales.ts'
import type { OcrSettingsState } from './ocr-settings.ts'
import type { KnowledgeEntryInjected } from './remote.ts'

/** Props supplied to {@link KnowledgeEntry} by `conversation.session.header.utilities`. */
export type KnowledgeEntryProps =
  Pick<PropsRuntime<'conversation.session.header.utilities'>, 'sessionId' | 'useSession' | 'useSessions' | 'useWorkspaces'>
  & PropsLocale<typeof NS>
  & InjectFace<KnowledgeEntryInjected>

/** Abbreviate a long filesystem path to its trailing directory segments for compact header display. */
export function summarizeWorkspacePath(rawPath: string): string {
  const normalized = rawPath.replace(/\\/gu, '/').replace(/\/+$/u, '')
  const parts = normalized.split('/').filter(segment => segment.length > 0)
  if (parts.length <= 2) return normalized || rawPath
  return `…/${parts.slice(-2).join('/')}`
}

/**
 * Render the Session-header workspace knowledge capsule when the Session belongs to a workspace folder.
 * Never renders a library picker in the Composer; all indexing remains automatically bound to the Session's workspace folder.
 * @param props - Session identity, Session and Workspace selectors, localized dictionary, and injected Remote actions.
 * @returns Header status capsule and optional popover, or `null` when the Session has no associated workspace.
 */
const NOOP_UNSUBSCRIBE = (): void => {}
const EMPTY_EMBEDDING_STATE: EmbeddingSettingsState | null = null
const EMPTY_OCR_STATE: OcrSettingsState | null = null

function useOptionalObservable<T>(source: HostObservable<T> | undefined, fallback: T): T {
  return useSyncExternalStore(
    useCallback(
      (listener: () => void) => (source === undefined ? NOOP_UNSUBSCRIBE : source.subscribe(listener)),
      [source],
    ),
    () => (source === undefined ? fallback : source.getSnapshot()),
    () => (source === undefined ? fallback : source.getSnapshot()),
  )
}

export function KnowledgeEntry({
  sessionId, useSession, useSessions, useWorkspaces, workspaceActions, subscribeReset, renderOriginal, readCitationPreview,
  prefillDraft, uploadWorkspaceFile, libraries, openSettings, embeddingSettings, ocrSettings, localPdfOcrStatus, t, ...sessionActions
}: KnowledgeEntryProps): React.JSX.Element {
  const workspace = useWorkspaces((snapshot) => {
    let matched: WorkspaceView | undefined
    for (const item of snapshot.items) {
      if (!item.sessionIds.includes(sessionId)) continue
      if (matched !== undefined) return undefined
      matched = item
    }
    return matched
  })
  const cwd = useSessions((snapshot) => {
    const summary = snapshot.byId[sessionId]
    return summary?.origin === 'subagent' ? undefined : summary?.cwd
  })
  const isRoot = useSession(snapshot => snapshot.subagent === null)
  const blank = useSession(snapshot => snapshot.blank)
  // Workspace membership may survive a missing cwd, so corroborate it with the Session catalog.
  const useWorkspace = workspaceActions !== undefined && isRoot && workspace !== undefined && workspace.path === cwd
  const workspacePath = workspace !== undefined && (cwd === undefined || workspace.path === cwd) ? workspace.path : null
  const entryKey = `${sessionId}\0${workspacePath ?? ''}\0${useWorkspace ? workspace.workspaceId : ''}`
  const optionalEntryProps = pickDefined({
    subscribeReset, renderOriginal, readCitationPreview, prefillDraft, openSettings,
    embeddingSettings, ocrSettings, localPdfOcrStatus,
    uploadWorkspaceFile: isRoot ? uploadWorkspaceFile : undefined,
    libraries: isRoot ? libraries : undefined,
    citationWorkspaceId: workspace?.workspaceId,
  })
  return (
    <WorkspaceKnowledgeEntry
      key={entryKey}
      {...(useWorkspace ? workspaceActions : sessionActions)}
      {...optionalEntryProps}
      sessionId={sessionId}
      t={t}
      targetId={useWorkspace ? workspace.workspaceId : sessionId}
      workspacePath={workspacePath}
      blank={blank}
    />
  )
}

type WorkspaceEntryProps = Omit<KnowledgeEntryProps, 'sessionId' | 'useSession' | 'useSessions' | 'useWorkspaces' | 'workspaceActions'> & {
  readonly targetId: string
  readonly sessionId: string
  readonly citationWorkspaceId?: WorkspaceView['workspaceId']
  readonly workspacePath: string | null
  readonly blank: boolean
}

function formatSyncTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' }).format(date)
}

function WorkspaceKnowledgeEntry({
  targetId, sessionId, citationWorkspaceId, workspacePath, blank, t, status, watchStatus,
  subscribeReset, searchIndex, sync, renderOriginal, readCitationPreview, prefillDraft, uploadWorkspaceFile, libraries,
  openSettings, embeddingSettings, ocrSettings, localPdfOcrStatus,
}: WorkspaceEntryProps): React.JSX.Element | null {
  const [open, setOpen] = useState(false)
  const [placement, setPlacement] = useState<{ readonly side: 'top' | 'bottom'; readonly align: 'start' | 'end' }>({
    side: 'bottom',
    align: 'end',
  })
  const [kbStatus, setKbStatus] = useState<KnowledgeStatus | null>(null)
  const [syncing, setSyncing] = useState(false)
  const [syncBanner, setSyncBanner] = useState<string | null>(null)
  const [syncError, setSyncError] = useState<string | null>(null)
  const [statusError, setStatusError] = useState<string | null>(null)
  const [statusErrorDismissed, setStatusErrorDismissed] = useState(false)
  const [streamDisconnected, setStreamDisconnected] = useState(false)
  const [statusRevision, setStatusRevision] = useState(0)
  const [quickUploading, setQuickUploading] = useState(false)
  const [quickUploadMessage, setQuickUploadMessage] = useState<string | null>(null)
  const [quickUploadFailed, setQuickUploadFailed] = useState(false)
  const [bindingBusy, setBindingBusy] = useState(false)
  const [bindingMutationError, setBindingMutationError] = useState<string | null>(null)
  const [quickCreateOpen, setQuickCreateOpen] = useState(false)
  const [quickCreateName, setQuickCreateName] = useState('')
  const [quickCreateBusy, setQuickCreateBusy] = useState(false)
  const [quickCreateError, setQuickCreateError] = useState<string | null>(null)
  const [quickCreateNotice, setQuickCreateNotice] = useState<string | null>(null)
  const [externalSearchQuery, setExternalSearchQuery] = useState<{ readonly query: string; readonly seq: number } | null>(null)
  const syncRequest = useRef<AbortController | undefined>(undefined)
  const quickUploadRequest = useRef<AbortController | undefined>(undefined)
  const bindingRequest = useRef<AbortController | undefined>(undefined)
  const quickCreateRequest = useRef<AbortController | undefined>(undefined)
  const quickUploadPickerRef = useRef<HTMLInputElement | null>(null)
  const embeddingState = useOptionalObservable(embeddingSettings, EMPTY_EMBEDDING_STATE)
  const ocrState = useOptionalObservable(ocrSettings, EMPTY_OCR_STATE)
  const wrapperRef = useRef<HTMLDivElement | null>(null)
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const [externalStyle, setExternalStyle] = useState<React.CSSProperties | null>(null)
  const lastDismissedAt = useRef(0)

  const handleOpenChange = useCallback((nextOpen: boolean): void => {
    if (!nextOpen) {
      lastDismissedAt.current = Date.now()
      setExternalStyle(null)
    }
    setOpen(nextOpen)
  }, [])

  useDismissOnOutsidePointer(wrapperRef, open, handleOpenChange, popoverRef)

  const anchoredStyle = useAnchoredPosition({
    open,
    anchorRef: buttonRef,
    panelRef: popoverRef,
    side: placement.side,
    align: placement.align,
    gap: 6,
    margin: 12,
  })

  useEffect(() => {
    setStatusError(null)
    setStatusErrorDismissed(false)
    setStreamDisconnected(false)
    const controller = new AbortController()
    const { signal } = controller
    void (async () => {
      try {
        if (watchStatus === undefined) {
          const next = await status(targetId, signal)
          if (!signal.aborted) setKbStatus(next)
          return
        }
        for await (const next of watchStatus(targetId, signal)) {
          if (signal.aborted) return
          setKbStatus(next)
          setStatusError(null)
          setStatusErrorDismissed(false)
          setStreamDisconnected(false)
        }
        if (!signal.aborted && !blank) setStreamDisconnected(true)
      } catch (error) {
        if (!signal.aborted && !blank) setStatusError(formatKnowledgeError(error, t))
      }
    })()
    return () => { controller.abort() }
  }, [blank, status, statusRevision, t, targetId, watchStatus])

  const retryStatus = useCallback(() => { setStatusRevision(current => current + 1) }, [])
  const formatFileChunks = useCallback((count: number) => t('fileChunks', { count }), [t])
  useEffect(() => subscribeReset?.(retryStatus), [retryStatus, subscribeReset])
  useEffect(() => () => {
    syncRequest.current?.abort()
    syncRequest.current = undefined
    quickUploadRequest.current?.abort()
    quickUploadRequest.current = undefined
    bindingRequest.current?.abort()
    bindingRequest.current = undefined
    quickCreateRequest.current?.abort()
    quickCreateRequest.current = undefined
  }, [])

  const effectivePath = kbStatus?.workspaceRoot ?? workspacePath
  const remote = kbStatus?.ragflow
  const hasWorkspaceScope = effectivePath !== null && effectivePath !== ''
  const hasGlobalScope = !hasWorkspaceScope && kbStatus?.raglite === true
  const canOperate = hasWorkspaceScope || hasGlobalScope
  const attachedLibrarySignature = kbStatus?.attachedLibraryIds?.join(',') ?? ''
  const quickUploadLibraryId = citationWorkspaceId === undefined
    ? (kbStatus?.defaultLibraryId ?? kbStatus?.libraries?.[0]?.id)
    : undefined

  const bindingResource = useAbortableResource<WorkspaceLibraryBinding | null>(
    signal => (
      libraries === undefined || citationWorkspaceId === undefined
        ? Promise.resolve(null)
        : libraries.workspaceLibraries(citationWorkspaceId, signal)
    ),
    [attachedLibrarySignature, citationWorkspaceId, libraries, statusRevision],
    {
      enabled: open && hasWorkspaceScope && remote === undefined && libraries !== undefined && citationWorkspaceId !== undefined,
      initialData: null,
    },
  )
  const binding = bindingResource.data
  const setBinding = bindingResource.setData
  const clearBindingResourceError = bindingResource.clearError
  const bindingError = bindingMutationError
    ?? (bindingResource.error === null ? null : formatKnowledgeError(bindingResource.error, t))
  const dismissBindingError = (): void => {
    setBindingMutationError(null)
    clearBindingResourceError()
  }

  useEffect(() => {
    setBindingMutationError(null)
  }, [attachedLibrarySignature, citationWorkspaceId, open, remote, statusRevision])

  const { data: ocrRuntimeStatus } = useAbortableResource<KnowledgeLocalPdfOcrStatus | null>(
    signal => (localPdfOcrStatus === undefined ? Promise.resolve(null) : localPdfOcrStatus(signal)),
    [localPdfOcrStatus, statusRevision],
    {
      enabled: open && remote === undefined && localPdfOcrStatus !== undefined,
      initialData: null,
      onError: (error) => {
        console.debug('[ui-avenlo-knowledge] OCR readiness probe unavailable:', error)
      },
    },
  )

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.key !== 'Escape' || isImeComposing(event)) return
      if (document.querySelector('dialog[open]') !== null) return
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
      buttonRef.current?.focus({ preventScroll: true })
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  const handleToggle = useCallback((): void => {
    const nextOpen = !open
    setExternalStyle(null)
    if (nextOpen) {
      setStatusErrorDismissed(false)
      if (typeof window !== 'undefined' && buttonRef.current !== null) {
        const rect = buttonRef.current.getBoundingClientRect()
        const spaceBelow = window.innerHeight - rect.bottom
        const side = spaceBelow < 320 && rect.top > spaceBelow ? 'top' : 'bottom'
        const align = rect.right - 360 < 12 && window.innerWidth - rect.left >= rect.right ? 'start' : 'end'
        setPlacement({ side, align })
      }
    }
    setOpen(nextOpen)
  }, [open])

  const handleQuickUpload = async (files: readonly File[]): Promise<void> => {
    if (
      files.length === 0
      || uploadWorkspaceFile === undefined
      || (citationWorkspaceId === undefined && quickUploadLibraryId === undefined)
      || quickUploadRequest.current !== undefined
    ) {
      return
    }
    const controller = new AbortController()
    quickUploadRequest.current = controller
    setQuickUploading(true)
    setQuickUploadFailed(false)
    setQuickUploadMessage(null)
    let indexed = 0
    let partialOcr = 0
    let ocrRequired = 0
    let pending = 0
    let failed = 0
    try {
      for (const [index, file] of files.entries()) {
        if (controller.signal.aborted) break
        setQuickUploadMessage(t('uploadInProgress', { name: file.name, position: index + 1, total: files.length }))
        try {
          const outcome = await uploadWorkspaceFile(
            citationWorkspaceId ?? '',
            file,
            controller.signal,
            undefined,
            undefined,
            quickUploadLibraryId,
          )
          if (outcome.kind === 'saved') {
            if (outcome.fileStatus === 'indexed') {
              indexed += 1
              if (outcome.partialOcr === true) partialOcr += 1
            } else if (outcome.fileStatus === 'ocr_required') {
              ocrRequired += 1
            } else if (outcome.fileStatus === 'pending' || outcome.fileStatus === 'processing') {
              pending += 1
            } else {
              failed += 1
            }
          } else {
            failed += 1
          }
        } catch {
          failed += 1
        }
      }
      if (!controller.signal.aborted) {
        const savedNonFailed = indexed + ocrRequired + pending
        const isGlobalTarget = hasGlobalScope || quickUploadLibraryId !== undefined || kbStatus?.raglite === true
        const indexedKey = partialOcr > 0 ? 'uploadPartialOcr' : (isGlobalTarget ? 'uploadIndexedGlobal' : 'uploadIndexed')
        if (failed > 0 && savedNonFailed === 0) {
          setQuickUploadFailed(true)
          setQuickUploadMessage(t('uploadFailed'))
        } else {
          setQuickUploadFailed(failed > 0)
          const parts: string[] = []
          if (failed > 0) parts.push(t('uploadPartialSuccess', { succeeded: indexed, failed }))
          else if (indexed > 0) parts.push(t(indexedKey))
          if (ocrRequired > 0) parts.push(t('uploadOcrRequired'))
          if (pending > 0) parts.push(t('uploadRagflowQueued'))
          setQuickUploadMessage(parts.join(' '))
        }
        retryStatus()
      }
    } finally {
      if (quickUploadRequest.current === controller) {
        quickUploadRequest.current = undefined
        setQuickUploading(false)
      }
    }
  }

  const handleQuickCreateLibrary = async (event: React.SyntheticEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    const trimmed = quickCreateName.trim()
    if (trimmed === '' || libraries?.createLibrary === undefined || quickCreateRequest.current !== undefined) return
    const controller = new AbortController()
    quickCreateRequest.current = controller
    setQuickCreateBusy(true)
    setQuickCreateError(null)
    setQuickCreateNotice(null)
    try {
      const created = await libraries.createLibrary(trimmed, controller.signal)
      if (!controller.signal.aborted) {
        setQuickCreateName('')
        setQuickCreateOpen(false)
        setQuickCreateNotice(t('quickCreateLibrarySuccess', { name: created.name }))
        retryStatus()
      }
    } catch (error) {
      if (!controller.signal.aborted) setQuickCreateError(formatKnowledgeError(error, t))
    } finally {
      if (quickCreateRequest.current === controller) {
        quickCreateRequest.current = undefined
        setQuickCreateBusy(false)
      }
    }
  }

  const handleToggleLibrary = async (libraryId: string, checked: boolean): Promise<void> => {
    if (libraries === undefined || citationWorkspaceId === undefined || binding === null || bindingRequest.current !== undefined) return
    const nextAttached = checked
      ? (binding.attachedLibraryIds.includes(libraryId) ? binding.attachedLibraryIds : [...binding.attachedLibraryIds, libraryId])
      : binding.attachedLibraryIds.filter(id => id !== libraryId)
    const nextDefault = nextAttached.length === 0
      ? null
      : (binding.defaultLibraryId !== null && nextAttached.includes(binding.defaultLibraryId))
        ? binding.defaultLibraryId
        : (nextAttached[0] ?? null)
    const controller = new AbortController()
    bindingRequest.current = controller
    setBindingBusy(true)
    dismissBindingError()
    try {
      const updated = await libraries.setWorkspaceLibraries(citationWorkspaceId, nextAttached, nextDefault, controller.signal)
      if (!controller.signal.aborted) {
        setBinding(updated)
        retryStatus()
      }
    } catch (error) {
      if (!controller.signal.aborted) setBindingMutationError(formatKnowledgeError(error, t))
    } finally {
      if (bindingRequest.current === controller) {
        bindingRequest.current = undefined
        setBindingBusy(false)
      }
    }
  }

  const handleSync = useCallback(async (): Promise<void> => {
    if (syncRequest.current !== undefined) return
    const controller = new AbortController()
    syncRequest.current = controller
    setSyncing(true)
    setSyncError(null)
    setSyncBanner(null)
    try {
      const summary = await sync(targetId, controller.signal)
      if (controller.signal.aborted) return
      if (watchStatus === undefined) {
        setKbStatus(prev => ({
          ...(prev?.raglite === true ? { raglite: true as const } : {}),
          ...(prev?.attachedLibraryIds === undefined ? {} : { attachedLibraryIds: prev.attachedLibraryIds }),
          ...(prev?.defaultLibraryId === undefined ? {} : { defaultLibraryId: prev.defaultLibraryId }),
          ...(prev?.libraries === undefined ? {} : { libraries: prev.libraries }),
          ...(summary.ragflow === undefined ? {} : { ragflow: summary.ragflow }),
          workspaceRoot: summary.workspaceRoot,
          workspaceHash: summary.workspaceHash,
          indexedFileCount: summary.indexedFileCount,
          ...(summary.indexedFiles === undefined ? {} : { indexedFiles: summary.indexedFiles }),
          ocrRequiredFiles: summary.ocrRequired,
          errorFiles: summary.errors,
          skippedLargeFiles: summary.skippedLargeFiles,
          totalChunks: summary.totalChunks,
          lastSyncedAt: summary.syncedAt,
        }))
      }
      setSyncBanner(summary.ragflow !== undefined ? t('ragflowRefreshed') :
        t('syncDoneNotice', {
          added: summary.added.length,
          updated: summary.updated.length,
          removed: summary.removed.length,
        }),
      )
    } catch (error) {
      if (!controller.signal.aborted) setSyncError(formatKnowledgeError(error, t))
    } finally {
      if (syncRequest.current === controller) {
        syncRequest.current = undefined
        setSyncing(false)
      }
    }
  }, [sync, t, targetId, watchStatus])
  const handleSyncClick = useCallback(() => { void handleSync() }, [handleSync])
  const handleQuickUploadClick = useCallback(() => { quickUploadPickerRef.current?.click() }, [])
  const handleClosePopoverClick = useCallback(() => { setOpen(false); buttonRef.current?.focus() }, [])
  const handleOpenSettings = useCallback(() => { setOpen(false); openSettings?.() }, [openSettings])

  const indexedCount = remote?.parsedDocumentCount ?? kbStatus?.indexedFileCount ?? 0
  const chunkCount = kbStatus?.totalChunks ?? 0
  const ocrFiles = kbStatus?.ocrRequiredFiles ?? []
  const skippedLarge = kbStatus?.skippedLargeFiles ?? 0
  const hasCount = kbStatus !== null && (remote === undefined || remote.state === 'ready')

  useEffect(() => {
    if (typeof window === 'undefined') return
    window.dispatchEvent(new CustomEvent('avenlo:knowledge-status', {
      detail: { sessionId, fileCount: hasCount ? indexedCount : 0, ready: hasCount },
    }))
  }, [sessionId, hasCount, indexedCount])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onOpenKnowledge = (event: Event): void => {
      const detail = (event as CustomEvent<{
        readonly sessionId?: unknown
        readonly open?: unknown
        readonly query?: unknown
        readonly anchorRect?: { readonly top?: number; readonly left?: number }
      } | undefined>).detail
      if (typeof detail?.sessionId === 'string' && detail.sessionId !== sessionId) return
      if (detail?.open === false) {
        setOpen(false)
        setExternalStyle(null)
        return
      }
      if (detail?.open === undefined && Date.now() - lastDismissedAt.current < 180) return
      if (typeof detail?.query === 'string' && detail.query.trim() !== '') {
        setExternalSearchQuery(prev => ({ query: detail.query as string, seq: (prev?.seq ?? 0) + 1 }))
      }
      const vw = window.innerWidth
      const vh = window.innerHeight
      const width = Math.min(360, Math.max(240, vw - 24))
      const rect = detail?.anchorRect
      const left = rect !== undefined && typeof rect.left === 'number'
        ? (rect.left - width - 12 >= 12 ? rect.left - width - 12 : Math.min(Math.max(12, rect.left - width + 24), vw - width - 12))
        : Math.max(12, vw - width - 312)
      const preferredTop = rect !== undefined && typeof rect.top === 'number' ? Math.max(88, rect.top - 220) : 88
      const top = Math.max(56, Math.min(preferredTop, Math.max(56, vh - 540)))
      const maxHeight = Math.min(580, Math.max(260, vh - top - 20))
      setStatusErrorDismissed(false)
      setExternalStyle({ left, top, maxHeight, overflowY: 'auto' })
      setOpen(previous => (typeof detail?.open === 'boolean' ? detail.open : !previous))
    }
    window.addEventListener('avenlo:open-knowledge-entry', onOpenKnowledge)
    return () => { window.removeEventListener('avenlo:open-knowledge-entry', onOpenKnowledge) }
  }, [sessionId])
  const capsuleLabel = statusError !== null || (streamDisconnected && kbStatus === null)
    ? t('statusUnavailable')
    : hasCount ? t('capsuleIndexed', { count: indexedCount }) : t('capsuleLabel')

  const retrievalReadinessKey: KnowledgeUiKey = remote !== undefined
    ? 'readinessRagflow'
    : embeddingState?.available === true && embeddingState.configured
      ? ((embeddingState.savedMode ?? embeddingState.mode) === 'bailian' ? 'readinessSemanticCloud' : 'readinessSemanticLocal')
      : 'readinessKeywordOnly'
  const semanticActive = retrievalReadinessKey !== 'readinessKeywordOnly'
  const ocrReadinessKey: KnowledgeUiKey | null = remote !== undefined
    ? null
    : (ocrState?.available === true && ocrState.configured) || ocrRuntimeStatus?.source === 'custom'
      ? 'readinessOcrEnabled'
      : ocrRuntimeStatus?.source === 'bundled' || ocrRuntimeStatus?.bundledAvailable === true
        ? 'readinessOcrBundled'
        : 'readinessOcrOff'
  const ocrActive = ocrReadinessKey === 'readinessOcrEnabled' || ocrReadinessKey === 'readinessOcrBundled'
  const canQuickCreateLibrary = remote === undefined && libraries?.createLibrary !== undefined

  const title = t('popoverTitle')
  const panel = (
    <div
      ref={popoverRef}
      className={css.popover}
      style={externalStyle ?? anchoredStyle ?? { visibility: 'hidden', left: 0, top: 0 }}
      role="dialog"
      aria-label={title}
    >
      <div className={css.headerRow}>
        <h2 className={css.heading}>{title}</h2>
        <div className={css.headerActions}>
          <Button size="sm" variant="outline" className={css.syncBtn}
            disabled={syncing || !canOperate || (remote !== undefined && remote.state !== 'ready')}
            onClick={handleSyncClick}>{syncing ? t('syncingButton') : t('syncButton')}</Button>
          {canOperate && remote === undefined && uploadWorkspaceFile !== undefined
            && (citationWorkspaceId !== undefined || quickUploadLibraryId !== undefined) && (
            <>
              <input ref={quickUploadPickerRef} hidden type="file" multiple aria-label={t('quickUploadButton')}
                onChange={(event) => {
                  const files = Array.from(event.currentTarget.files ?? [])
                  event.currentTarget.value = ''
                  void handleQuickUpload(files)
                }} />
              <Button size="sm" variant="outline" className={css.uploadBtn}
                disabled={quickUploading || syncing} onClick={handleQuickUploadClick}>{t('quickUploadButton')}</Button>
            </>
          )}
          <Button size="sm" variant="ghost" className={css.closeBtn} aria-label={t('closePopover')}
            icon={<IconCloseOutlineRegular size={14} />} onClick={handleClosePopoverClick} />
        </div>
      </div>

      {(openSettings !== undefined || canQuickCreateLibrary) && (
        <div className={css.quickNavRow} data-avenlo-kb-quick-nav="">
          {openSettings !== undefined && (
            <button
              type="button"
              className={css.quickNavBtn}
              data-avenlo-kb-open-settings=""
              onClick={handleOpenSettings}
            >
              {t('quickManageSettings')}
            </button>
          )}
          {canQuickCreateLibrary && (
            <button
              type="button"
              className={css.quickNavBtn}
              aria-expanded={quickCreateOpen}
              data-avenlo-kb-quick-create-toggle=""
              onClick={() => {
                setQuickCreateError(null)
                setQuickCreateOpen(prev => !prev)
              }}
            >
              {t('quickCreateLibraryButton')}
            </button>
          )}
        </div>
      )}

      {quickCreateOpen && canQuickCreateLibrary && (
        <form className={css.quickCreateForm} onSubmit={(event) => { void handleQuickCreateLibrary(event) }}>
          <input
            type="text"
            className={css.quickCreateInput}
            maxLength={80}
            placeholder={t('quickCreateLibraryPlaceholder')}
            aria-label={t('quickCreateLibraryPlaceholder')}
            value={quickCreateName}
            disabled={quickCreateBusy}
            onChange={(event) => { setQuickCreateName(event.currentTarget.value) }}
          />
          <button
            type="submit"
            className={css.syncBtn}
            disabled={quickCreateBusy || quickCreateName.trim() === ''}
            data-avenlo-kb-quick-create-submit=""
          >
            {t('quickCreateLibrarySubmit')}
          </button>
          <button
            type="button"
            className={css.syncBtn}
            disabled={quickCreateBusy}
            onClick={() => {
              setQuickCreateOpen(false)
              setQuickCreateError(null)
            }}
          >
            {t('quickCreateLibraryCancel')}
          </button>
        </form>
      )}

      {quickCreateNotice !== null && (
        <div className={css.quickUploadStatus} role="status">{quickCreateNotice}</div>
      )}
      {quickCreateError !== null && (
        <div className={css.errorBanner}>
          <span role="alert" className={css.error}>{quickCreateError}</span>
          <button type="button" className={css.syncBtn} onClick={() => { setQuickCreateError(null) }}>
            {t('dismissError')}
          </button>
        </div>
      )}

      <div
        className={css.readinessRow}
        role="group"
        aria-label={t('readinessGroupLabel')}
        data-avenlo-kb-readiness=""
      >
        <span
          className={semanticActive ? `${css.readinessPill} ${css.readinessPillActive}` : css.readinessPill}
          data-readiness-kind="retrieval"
          data-active={semanticActive ? 'true' : undefined}
        >
          {t(retrievalReadinessKey)}
        </span>
        {ocrReadinessKey !== null && (
          <span
            className={ocrActive ? `${css.readinessPill} ${css.readinessPillActive}` : css.readinessPill}
            data-readiness-kind="ocr"
            data-active={ocrActive ? 'true' : undefined}
          >
            {t(ocrReadinessKey)}
          </span>
        )}
      </div>

      {quickUploadMessage !== null && (
        <div className={quickUploadFailed ? css.errorBanner : css.quickUploadStatus} role={quickUploadFailed ? undefined : 'status'}>
          <span role={quickUploadFailed ? 'alert' : undefined} className={quickUploadFailed ? css.error : undefined}>
            {quickUploadMessage}
          </span>
          {quickUploadFailed && (
            <button
              type="button"
              className={css.syncBtn}
              onClick={() => {
                setQuickUploadMessage(null)
                setQuickUploadFailed(false)
              }}
            >
              {t('dismissError')}
            </button>
          )}
        </div>
      )}

      {!canOperate ? <div className={css.notice}>{t('openWorkspaceHelp')}</div>
        : hasGlobalScope ? <div className={css.pathRow}>{t('globalScopeLine')}</div>
          : <div className={css.pathRow} title={effectivePath ?? ''}>{t('workspacePathLine', { path: summarizeWorkspacePath(effectivePath ?? '') })}</div>}

      {(statusError !== null || streamDisconnected) && !statusErrorDismissed && (
        <div className={css.errorBanner}>
          <span role="alert" className={css.error}>
            {statusError === null || statusError === '' ? t('statusUnavailable') : statusError}
          </span>
          <div className={css.headerActions}>
            <button type="button" className={css.syncBtn} onClick={retryStatus}>{t('retryStatus')}</button>
            <button
              type="button"
              className={css.syncBtn}
              onClick={() => {
                setStatusErrorDismissed(true)
                setStreamDisconnected(false)
              }}
            >
              {t('dismissError')}
            </button>
          </div>
        </div>
      )}

      {kbStatus !== null && (
        <>
          <div className={css.statLine}>
            {remote === undefined ? t('indexedSummary', { files: indexedCount, chunks: chunkCount }) : remote.state === 'ready'
              ? t('ragflowCounts', { files: remote.documentCount ?? 0, parsed: indexedCount, chunks: chunkCount })
              : t(remote.state === 'unbound' ? 'ragflowUnbound' : remote.state === 'unconfigured' ? 'ragflowUnconfigured' : 'ragflowUnavailable')}
          </div>

          {remote === undefined && <div className={css.statLine}>
            {kbStatus.lastSyncedAt
              ? t('lastSyncedLabel', { time: formatSyncTime(kbStatus.lastSyncedAt) })
              : t('neverSynced')}
          </div>}

          {skippedLarge > 0 && (
            <div className={css.statLine}>
              {t('skippedLargeLabel', { count: skippedLarge })}
            </div>
          )}

          {kbStatus.indexedFiles !== undefined && kbStatus.indexedFiles.length > 0 && (
            <details className={css.ocrSection}>
              <summary>{t('indexedFilesTitle', { count: indexedCount })}</summary>
              <KnowledgeFileRows
                kind="indexed"
                files={kbStatus.indexedFiles}
                formatChunks={formatFileChunks}
                listClassName={css.ocrList}
                itemClassName={css.ocrItem}
              />
              {indexedCount > kbStatus.indexedFiles.length && <p className={css.notice}>
                {t('indexedFilesLimit', { count: kbStatus.indexedFiles.length })}
              </p>}
            </details>
          )}

          {searchIndex !== undefined && statusError === null
            && (remote?.state === 'ready' || (!remote && (kbStatus.lastSyncedAt !== null || kbStatus.indexedFileCount > 0 || (kbStatus.libraries?.length ?? 0) > 0))) && (
            <Suspense fallback={null}><LazyKnowledgeIndexSearch
              key={kbStatus.workspaceHash}
              targetId={targetId}
              search={searchIndex}
              t={t}
              compactFilters
              hidePathPrefix={remote !== undefined}
              {...(externalSearchQuery === null ? {} : { externalQuery: externalSearchQuery })}
              {...(prefillDraft === undefined ? {} : {
                prefillDraft,
                onAskCurrentPage: async (draft: string) => {
                  await prefillDraft(sessionId, draft)
                  setOpen(false)
                },
              })}
              {...pickDefined({
                readCitationPreview,
                onResyncCitation: canOperate ? handleSync : undefined,
                renderOriginal: renderOriginal !== undefined && (citationWorkspaceId !== undefined || kbStatus.raglite === true)
                  ? renderOriginal
                  : undefined,
              })}
              citationWorkspaceId={citationWorkspaceId ?? ''}
              sessionId={sessionId}
            /></Suspense>
          )}

          {kbStatus.errorFiles.length > 0 && <div className={css.ocrSection}>
            <div>{t('indexErrors', { count: kbStatus.errorFiles.length })}</div>
            <ul className={css.ocrList}>
              {kbStatus.errorFiles.slice(0, 10).map((item, index) => <li key={`${index}:${item.path}`} className={css.ocrItem}>
                <code>{item.path}</code> — {item.diagnostic}
              </li>)}
            </ul>
            {kbStatus.errorFiles.length > 10 && (
              <div className={css.errorBanner} data-avenlo-kb-errors-overflow="">
                <span className={css.notice}>{t('indexErrorsMore', { count: kbStatus.errorFiles.length - 10 })}</span>
                {openSettings !== undefined && (
                  <Button size="sm" variant="outline" className={css.syncBtn} onClick={handleOpenSettings}>
                    {t('indexErrorsManageInSettings')}
                  </Button>
                )}
              </div>
            )}
          </div>}

          {remote === undefined && ocrFiles.length > 0 && <div className={css.ocrSection}>
            <div>{t('ocrSectionTitle', { count: ocrFiles.length })}</div>
            <KnowledgeFileRows kind="diagnostic" files={ocrFiles} listClassName={css.ocrList} itemClassName={css.ocrItem} />
          </div>}

          {hasWorkspaceScope && remote === undefined && libraries !== undefined && citationWorkspaceId !== undefined && (
            <div className={css.quickLibrariesSection}>
              <div className={css.quickLibrariesTitle}>{t('quickLibrariesTitle')}</div>
              {bindingError !== null && (
                <div className={css.errorBanner}>
                  <span className={css.error} role="alert">{bindingError}</span>
                  <button type="button" className={css.syncBtn} onClick={dismissBindingError}>
                    {t('dismissError')}
                  </button>
                </div>
              )}
              {binding !== null && (binding.libraries.length === 0 ? (
                <div className={css.notice}>{t('quickNoLibraries')}</div>
              ) : (
                <ul className={css.quickLibraryList} aria-label={t('quickLibrariesTitle')}>
                  {binding.libraries.map(lib => (
                    <li key={lib.id}>
                      <label className={css.quickLibraryRow}>
                        <input
                          type="checkbox"
                          disabled={bindingBusy}
                          checked={binding.attachedLibraryIds.includes(lib.id)}
                          onChange={(event) => { void handleToggleLibrary(lib.id, event.currentTarget.checked) }}
                        />
                        <span>{lib.name}</span>
                        {binding.defaultLibraryId === lib.id && (
                          <span className={css.quickDefaultBadge}>{t('quickLibrariesDefault')}</span>
                        )}
                      </label>
                    </li>
                  ))}
                </ul>
              ))}
            </div>
          )}

          {hasGlobalScope && remote === undefined && (
            <div className={css.quickLibrariesSection}>
              <div className={css.quickLibrariesTitle}>{t('quickGlobalLibrariesTitle')}</div>
              {(kbStatus.libraries?.length ?? 0) === 0 ? (
                <div className={css.notice}>{t('quickNoGlobalLibraries')}</div>
              ) : (
                <ul className={css.quickLibraryList} aria-label={t('quickGlobalLibrariesTitle')}>
                  {(kbStatus.libraries ?? []).map(lib => (
                    <li key={lib.id} className={css.quickLibraryRow}>
                      <span>{lib.name}</span>
                      <span className={css.quickDefaultBadge}>
                        {t('libraryBadgeFiles', { files: lib.indexedFileCount, chunks: lib.totalChunks })}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </>
      )}

      {syncBanner !== null && <div className={css.notice}>{syncBanner}</div>}
      {syncError !== null && (
        <div className={css.errorBanner}>
          <span className={css.error} role="alert">{syncError}</span>
          <button type="button" className={css.syncBtn} onClick={() => { setSyncError(null) }}>
            {t('dismissError')}
          </button>
        </div>
      )}
    </div>
  )

  return (
    <div ref={wrapperRef} className={css.wrapper} data-avenlo-knowledge-entry="">
      <Button
        ref={buttonRef}
        size="sm"
        variant="ghost"
        className={css.capsule}
        title={statusError === null ? (hasCount ? t('capsuleTitleIndexed', { count: indexedCount }) : t('capsuleTitle')) : capsuleLabel}
        aria-label={statusError === null ? (hasCount ? t('capsuleAriaIndexed', { count: indexedCount }) : t('capsuleLabel')) : capsuleLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        icon={<IconPlanOutlineRegular size={14} />}
        onClick={handleToggle}
      >
        <span className={css.capsuleText}>{capsuleLabel}</span>
        {ocrFiles.length > 0 && <span data-ocr-indicator="" aria-hidden="true" />}
      </Button>

      {open && typeof document !== 'undefined' && createPortal(panel, document.body)}
    </div>
  )
}
