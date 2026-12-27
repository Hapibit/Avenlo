/** Independent named library shelf & multi-library workspace binding controls for RAGLite settings. */
import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react'
import type { KnowledgeLibrarySummary, WorkspaceLibraryBinding } from '@deepseek-ai/dsh-avenlo-knowledge/types'
import { SelectMenu, isImeComposing, type SelectMenuOption } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import css from './KnowledgeSettingsPage.module.css'
import { formatKnowledgeError, type NS } from './locales.ts'
import type { KnowledgeLibraryActions } from './remote.ts'

export interface KnowledgeLibraryManagerProps {
  readonly workspaceId?: string
  readonly section?: 'all' | 'shelf' | 'binding'
  readonly libraries: KnowledgeLibraryActions
  readonly selectedLibraryId: string | null
  readonly refreshToken: number
  readonly deferLoad?: boolean
  readonly onSelectLibrary: (libraryId: string | null) => void
  readonly onBindingUpdated: (binding: WorkspaceLibraryBinding | null) => void
  readonly onBindingFailed?: (workspaceId: string) => void
  readonly onUnsupported?: () => void
  readonly onCatalogMutated?: () => void
  readonly t: PropsLocale<typeof NS>['t']
}

const LIBRARIES_UNSUPPORTED_CODE = 'knowledge/libraries-unsupported'

function isLibrariesUnsupportedError(error: unknown): boolean {
  const remote = remoteErrorOf(error)
  if (remote !== undefined) {
    if (remote.code === LIBRARIES_UNSUPPORTED_CODE) return true
    if (remote.code !== 'gateway/internal') return false
  } else if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
    return error.code === LIBRARIES_UNSUPPORTED_CODE
  }
  const raw = error instanceof Error
    ? error.message
    : typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string'
      ? error.message
      : String(error)
  return raw.includes('当前知识库后端不支持独立资料库管理')
}

/**
 * Manage standalone RAGLite libraries (create/rename/delete/select) and bind 0..N libraries to the active workspace.
 */
export function KnowledgeLibraryManager({
  workspaceId,
  section = 'all',
  libraries,
  selectedLibraryId,
  refreshToken,
  deferLoad = false,
  onSelectLibrary,
  onBindingUpdated,
  onBindingFailed,
  onUnsupported,
  onCatalogMutated,
  t,
}: KnowledgeLibraryManagerProps): JSX.Element {
  const showShelf = section === 'all' || section === 'shelf'
  const showBinding = (section === 'all' || section === 'binding') && workspaceId !== undefined
  const [catalog, setCatalog] = useState<readonly KnowledgeLibrarySummary[]>([])
  const [binding, setBinding] = useState<WorkspaceLibraryBinding | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [retryCount, setRetryCount] = useState(0)
  const [managing, setManaging] = useState(false)
  const [newName, setNewName] = useState('')
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameText, setRenameText] = useState('')
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const opRequest = useRef<AbortController | undefined>(undefined)
  const selectedRef = useRef(selectedLibraryId)
  selectedRef.current = selectedLibraryId
  const onSelectRef = useRef(onSelectLibrary)
  onSelectRef.current = onSelectLibrary
  const onBindingRef = useRef(onBindingUpdated)
  onBindingRef.current = onBindingUpdated
  const onBindingFailedRef = useRef(onBindingFailed)
  onBindingFailedRef.current = onBindingFailed
  const onUnsupportedRef = useRef(onUnsupported)
  onUnsupportedRef.current = onUnsupported
  const onMutatedRef = useRef(onCatalogMutated)
  onMutatedRef.current = onCatalogMutated

  useEffect(() => {
    setRenamingId(null)
    setRenameText('')
    setConfirmDeleteId(null)
  }, [selectedLibraryId])

  useEffect(() => {
    setBusy(false)
    return () => {
      opRequest.current?.abort()
      opRequest.current = undefined
    }
  }, [workspaceId])

  const reload = useCallback(async (signal: AbortSignal) => {
    setError(null)
    if (section !== 'shelf' && workspaceId !== undefined) {
      const nextBinding = await libraries.workspaceLibraries(workspaceId, signal)
      if (signal.aborted) return
      setBinding(nextBinding)
      setCatalog(nextBinding.libraries)
      onBindingRef.current(nextBinding)
      if (section !== 'binding') {
        const currentSelected = selectedRef.current
        if (currentSelected === null || !nextBinding.libraries.some(lib => lib.id === currentSelected)) {
          onSelectRef.current(
            nextBinding.defaultLibraryId ?? nextBinding.attachedLibraryIds[0] ?? nextBinding.libraries[0]?.id ?? null,
          )
        }
      }
      return
    }
    const nextList = await libraries.listLibraries(signal)
    if (signal.aborted) return
    setBinding(null)
    setCatalog(nextList)
    onBindingRef.current(null)
    const currentSelected = selectedRef.current
    if (currentSelected === null || !nextList.some(lib => lib.id === currentSelected)) {
      onSelectRef.current(nextList[0]?.id ?? null)
    }
  }, [libraries, section, workspaceId])

  useEffect(() => {
    if (deferLoad) return
    const controller = new AbortController()
    let unsupported = false
    setLoading(true)
    void (async () => {
      try {
        await reload(controller.signal)
      } catch (err) {
        if (!controller.signal.aborted) {
          if (isLibrariesUnsupportedError(err) && onUnsupportedRef.current !== undefined) {
            unsupported = true
            onUnsupportedRef.current()
            return
          }
          setError(formatKnowledgeError(err, t))
          if (section === 'binding' && workspaceId !== undefined) onBindingFailedRef.current?.(workspaceId)
        }
      } finally {
        if (!controller.signal.aborted && !unsupported) setLoading(false)
      }
    })()
    return () => { controller.abort() }
  }, [deferLoad, reload, refreshToken, retryCount, section, t, workspaceId])

  const runAction = useCallback(async (work: (signal: AbortSignal) => Promise<void>) => {
    if (opRequest.current !== undefined) return
    const controller = new AbortController()
    opRequest.current = controller
    setBusy(true)
    setError(null)
    try {
      await work(controller.signal)
    } catch (err) {
      if (!controller.signal.aborted) setError(formatKnowledgeError(err, t))
    } finally {
      if (opRequest.current === controller) {
        opRequest.current = undefined
        setBusy(false)
      }
    }
  }, [t])

  const handleToggleAttach = (libraryId: string, checked: boolean) => {
    if (workspaceId === undefined || binding === null) return
    const currentAttached = binding.attachedLibraryIds
    const nextAttached = checked
      ? (currentAttached.includes(libraryId) ? currentAttached : [...currentAttached, libraryId])
      : currentAttached.filter(id => id !== libraryId)
    const nextDefault = nextAttached.length === 0
      ? null
      : (binding.defaultLibraryId !== null && nextAttached.includes(binding.defaultLibraryId))
        ? binding.defaultLibraryId
        : (nextAttached[0] ?? null)
    void runAction(async (signal) => {
      const updated = await libraries.setWorkspaceLibraries(workspaceId, nextAttached, nextDefault, signal)
      if (signal.aborted) return
      setBinding(updated)
      setCatalog(updated.libraries)
      onBindingRef.current(updated)
      if (checked && selectedRef.current === null) onSelectRef.current(libraryId)
    })
  }

  const handleDefaultChange = useCallback((nextDefaultId: string) => {
    if (workspaceId === undefined || binding === null || nextDefaultId === '') return
    void runAction(async (signal) => {
      const updated = await libraries.setWorkspaceLibraries(workspaceId, binding.attachedLibraryIds, nextDefaultId, signal)
      if (signal.aborted) return
      setBinding(updated)
      setCatalog(updated.libraries)
      onBindingRef.current(updated)
      onSelectRef.current(nextDefaultId)
    })
  }, [binding, libraries, runAction, workspaceId])

  const handleCreate = useCallback(() => {
    const trimmed = newName.trim()
    if (trimmed === '') return
    void runAction(async (signal) => {
      const created = await libraries.createLibrary(trimmed, signal)
      if (signal.aborted) return
      setNewName('')
      onSelectRef.current(created.id)
      if (onMutatedRef.current !== undefined) {
        onMutatedRef.current()
      } else {
        await reload(signal)
      }
    })
  }, [libraries, newName, reload, runAction])

  const handleRenameSubmit = useCallback((libraryId: string) => {
    const trimmed = renameText.trim()
    if (trimmed === '') return
    void runAction(async (signal) => {
      await libraries.renameLibrary(libraryId, trimmed, signal)
      if (signal.aborted) return
      setRenamingId(null)
      setRenameText('')
      if (onMutatedRef.current !== undefined) {
        onMutatedRef.current()
      } else {
        await reload(signal)
      }
    })
  }, [libraries, reload, renameText, runAction])

  const handleDeleteConfirm = useCallback((libraryId: string) => {
    void runAction(async (signal) => {
      await libraries.deleteLibrary(libraryId, signal)
      if (signal.aborted) return
      setConfirmDeleteId(null)
      if (selectedRef.current === libraryId) onSelectRef.current(null)
      if (onMutatedRef.current !== undefined) {
        onMutatedRef.current()
      } else {
        await reload(signal)
      }
    })
  }, [libraries, reload, runAction])

  const displayLibraryName = useCallback(
    (name: string): string => (name === 'default-workspace' ? t('libraryDefaultName') : name),
    [t],
  )

  const attachedIds = useMemo(
    () => new Set(binding?.attachedLibraryIds ?? []),
    [binding?.attachedLibraryIds],
  )
  const catalogById = useMemo(
    () => new Map(catalog.map(item => [item.id, item])),
    [catalog],
  )
  const defaultSelectOptions = useMemo<readonly SelectMenuOption[]>(() => {
    const ids = binding?.attachedLibraryIds ?? []
    const options: SelectMenuOption[] = []
    for (const id of ids) {
      const lib = catalogById.get(id)
      if (lib !== undefined) {
        options.push({ value: lib.id, label: displayLibraryName(lib.name) })
      }
    }
    return options
  }, [binding?.attachedLibraryIds, catalogById, displayLibraryName])

  const manageOptions = useMemo<readonly SelectMenuOption[]>(
    () => catalog.map(lib => ({ value: lib.id, label: displayLibraryName(lib.name) })),
    [catalog, displayLibraryName],
  )
  const inspected = selectedLibraryId === null ? null : (catalogById.get(selectedLibraryId) ?? null)

  const handleManageSelect = useCallback((nextId: string) => {
    setRenamingId(null)
    setConfirmDeleteId(null)
    onSelectLibrary(nextId || null)
  }, [onSelectLibrary])
  const handleToggleManaging = useCallback(() => {
    setRenamingId(null)
    setConfirmDeleteId(null)
    setManaging(current => !current)
  }, [])
  const handleStartRename = useCallback(() => {
    if (inspected === null) return
    setConfirmDeleteId(null)
    setRenamingId(inspected.id)
    setRenameText(inspected.name)
  }, [inspected])
  const handleStartDelete = useCallback(() => {
    if (inspected !== null) setConfirmDeleteId(inspected.id)
  }, [inspected])
  const handleSubmitRenameClick = useCallback(() => {
    if (inspected !== null) handleRenameSubmit(inspected.id)
  }, [handleRenameSubmit, inspected])
  const handleCancelRename = useCallback(() => { setRenamingId(null) }, [])
  const handleConfirmDeleteClick = useCallback(() => {
    if (inspected !== null) handleDeleteConfirm(inspected.id)
  }, [handleDeleteConfirm, inspected])
  const handleCancelDelete = useCallback(() => { setConfirmDeleteId(null) }, [])
  const handleRetryList = useCallback(() => {
    setError(null)
    setRetryCount(value => value + 1)
  }, [])
  const dismissError = useCallback(() => { setError(null) }, [])

  return (
    <section className={css.card} aria-label={t(section === 'binding' ? 'libraryAttachedTitle' : 'librariesShelfTitle')}>
      {showBinding && (
        <div className={css.libraryBlock}>
          <h3>{t('libraryAttachedTitle')}</h3>
          {catalog.length === 0 && !loading ? (
            <p className={css.hint}>{t('libraryEmptyShelf')}</p>
          ) : (
            <ul className={css.libraryBindList}>
              {catalog.map(lib => (
                <li key={lib.id}>
                  <label className={css.checkOptionRow}>
                    <input
                      type="checkbox"
                      className={css.checkbox}
                      disabled={busy || loading}
                      checked={attachedIds.has(lib.id)}
                      onChange={(event) => { handleToggleAttach(lib.id, event.currentTarget.checked) }}
                    />
                    <span className={css.libraryBindMeta}>
                      <span>{displayLibraryName(lib.name)}</span>
                      {lib.indexedFileCount > 0 && <span className={css.hint}>{t('libraryBadgeFiles', { files: lib.indexedFileCount, chunks: lib.totalChunks })}</span>}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          )}
          {binding !== null && binding.attachedLibraryIds.length === 0 && catalog.length > 0 && (
            <p className={css.hint}>{t('libraryNoneAttached')}</p>
          )}
          {defaultSelectOptions.length > 0 && (
            <SelectMenu
              id="knowledge-default-library-select"
              label={t('libraryDefaultUploadLabel')}
              value={binding?.defaultLibraryId ?? defaultSelectOptions[0]?.value ?? ''}
              disabled={busy || loading}
              options={defaultSelectOptions}
              onChange={handleDefaultChange}
            />
          )}
          {showShelf && <div className={css.sectionDivider} />}
        </div>
      )}

      {showShelf && (
        <div className={css.libraryBlock}>
          {catalog.length === 0 && !loading && (
            <p className={css.hint}>{t('libraryEmptyShelf')}</p>
          )}

          {manageOptions.length > 0 && (
            <div className={css.libraryControlRow}>
              <div className={css.librarySelectCol}>
                <SelectMenu
                  id="knowledge-manage-library-select"
                  label={t('libraryManageSelect')}
                  value={inspected?.id ?? ''}
                  disabled={busy || loading}
                  options={manageOptions}
                  onChange={handleManageSelect}
                />
              </div>
              <Button
                variant="outline"
                size="sm"
                aria-expanded={managing}
                aria-controls="knowledge-library-management"
                disabled={busy}
                onClick={handleToggleManaging}
              >
                {t('librariesShelfTitle')}
              </Button>
            </div>
          )}
          <p className={css.hint}>{t('libraryGlobalHint')}</p>
          <div id="knowledge-library-management" hidden={!managing && manageOptions.length > 0}>
            <div className={css.management}>
              {inspected !== null && renamingId !== inspected.id && (
                <div className={css.libraryInlineActions}>
                  <Button variant="outline" size="sm" disabled={busy} onClick={handleStartRename}>
                    {t('libraryRenameButton')}
                  </Button>
                  {confirmDeleteId !== inspected.id && (
                    <Button
                      variant="outline"
                      size="sm"
                      className={css.dangerButton}
                      disabled={busy}
                      onClick={handleStartDelete}
                    >
                      {t('libraryDeleteButton')}
                    </Button>
                  )}
                </div>
              )}
              {inspected !== null && renamingId === inspected.id && (
                <div className={css.inlineCreateRow}>
                  <input
                    type="text"
                    className={css.textInput}
                    maxLength={80}
                    autoFocus
                    aria-label={t('libraryRenameAriaLabel')}
                    disabled={busy}
                    value={renameText}
                    onChange={(event) => { setRenameText(event.currentTarget.value) }}
                    onKeyDown={(event) => {
                      if (isImeComposing(event)) return
                      if (event.key === 'Enter' && !busy && renameText.trim() !== '') {
                        event.preventDefault()
                        handleRenameSubmit(inspected.id)
                      } else if (event.key === 'Escape') {
                        event.preventDefault()
                        event.stopPropagation()
                        setRenamingId(null)
                      }
                    }}
                  />
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy || renameText.trim() === ''}
                    onClick={handleSubmitRenameClick}
                  >
                    {t('libraryRenameSave')}
                  </Button>
                  <Button variant="ghost" size="sm" disabled={busy} onClick={handleCancelRename}>
                    {t('libraryRenameCancel')}
                  </Button>
                </div>
              )}

              {inspected !== null && confirmDeleteId === inspected.id && (
                <div className={css.confirmPrompt}>
                  <p className={css.hint}>{t('libraryDeletePrompt', { name: inspected.name })}</p>
                  <div className={css.actions}>
                    <Button
                      variant="outline"
                      size="sm"
                      className={css.dangerButton}
                      disabled={busy}
                      onClick={handleConfirmDeleteClick}
                    >
                      {t('fileRemoveConfirm')}
                    </Button>
                    <Button variant="ghost" size="sm" disabled={busy} onClick={handleCancelDelete}>
                      {t('libraryRenameCancel')}
                    </Button>
                  </div>
                </div>
              )}

              <div className={css.createStrip}>
                <div className={css.inlineCreateRow}>
                  <input
                    type="text"
                    className={css.textInput}
                    maxLength={80}
                    disabled={busy}
                    placeholder={t('libraryNewPlaceholder')}
                    aria-label={t('libraryNewPlaceholder')}
                    value={newName}
                    onChange={(event) => { setNewName(event.currentTarget.value) }}
                    onKeyDown={(event) => {
                      if (isImeComposing(event)) return
                      if (event.key === 'Enter' && !busy && newName.trim() !== '') {
                        event.preventDefault()
                        handleCreate()
                      } else if (event.key === 'Escape') {
                        event.preventDefault()
                        event.stopPropagation()
                        setNewName('')
                      }
                    }}
                  />
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy || newName.trim() === ''}
                    title={!busy && newName.trim() === '' ? t('libraryCreateDisabledHint') : undefined}
                    onClick={handleCreate}
                  >
                    {t('libraryCreateButton')}
                  </Button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {error !== null && (
        <div className={css.feedback}>
          <p role="alert" className={css.error}>{error}</p>
          <div className={css.actions}>
            <Button
              variant="outline"
              size="sm"
              disabled={busy || loading}
              onClick={handleRetryList}
            >
              {t('retryStatus')}
            </Button>
            <Button variant="ghost" size="sm" onClick={dismissError}>{t('dismissError')}</Button>
          </div>
        </div>
      )}
    </section>
  )
}
