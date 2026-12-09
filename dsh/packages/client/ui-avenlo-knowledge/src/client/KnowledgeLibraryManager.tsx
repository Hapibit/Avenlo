/** Independent named library shelf & multi-library workspace binding controls for RAGLite settings. */
import { useCallback, useEffect, useRef, useState, type JSX } from 'react'
import type { KnowledgeLibrarySummary, WorkspaceLibraryBinding } from '@deepseek-ai/dsh-avenlo-knowledge/types'
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import css from './KnowledgeSettingsPage.module.css'
import { KnowledgeSelectMenu, type KnowledgeSelectOption } from './KnowledgeSelectMenu.tsx'
import { formatKnowledgeError, isKnowledgeImeComposing, type NS } from './locales.ts'
import type { KnowledgeLibraryActions } from './remote.ts'

export interface KnowledgeLibraryManagerProps {
  readonly workspaceId?: string
  readonly section?: 'all' | 'shelf' | 'binding'
  readonly libraries: KnowledgeLibraryActions
  readonly selectedLibraryId: string | null
  readonly refreshToken: number
  readonly onSelectLibrary: (libraryId: string | null) => void
  readonly onBindingUpdated: (binding: WorkspaceLibraryBinding | null) => void
  readonly onCatalogMutated?: () => void
  readonly t: PropsLocale<typeof NS>['t']
}

function isAborted(signal: AbortSignal): boolean {
  return signal.aborted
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
  onSelectLibrary,
  onBindingUpdated,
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
    const controller = new AbortController()
    setLoading(true)
    void (async () => {
      try {
        await reload(controller.signal)
      } catch (err) {
        if (!controller.signal.aborted) setError(formatKnowledgeError(err, t))
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    })()
    return () => { controller.abort() }
  }, [reload, refreshToken, t])

  const runAction = async (work: (signal: AbortSignal) => Promise<void>) => {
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
  }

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
      onBindingUpdated(updated)
      if (checked && selectedLibraryId === null) onSelectLibrary(libraryId)
    })
  }

  const handleDefaultChange = (nextDefaultId: string) => {
    if (workspaceId === undefined || binding === null || nextDefaultId === '') return
    void runAction(async (signal) => {
      const updated = await libraries.setWorkspaceLibraries(workspaceId, binding.attachedLibraryIds, nextDefaultId, signal)
      if (signal.aborted) return
      setBinding(updated)
      setCatalog(updated.libraries)
      onBindingUpdated(updated)
      onSelectLibrary(nextDefaultId)
    })
  }

  const handleCreate = () => {
    const trimmed = newName.trim()
    if (trimmed === '') return
    void runAction(async (signal) => {
      const created = await libraries.createLibrary(trimmed, signal)
      if (signal.aborted) return
      setNewName('')
      await reload(signal)
      if (isAborted(signal)) return
      onSelectLibrary(created.id)
      onMutatedRef.current?.()
    })
  }

  const handleRenameSubmit = (libraryId: string) => {
    const trimmed = renameText.trim()
    if (trimmed === '') return
    void runAction(async (signal) => {
      await libraries.renameLibrary(libraryId, trimmed, signal)
      if (signal.aborted) return
      setRenamingId(null)
      setRenameText('')
      await reload(signal)
      if (isAborted(signal)) return
      onMutatedRef.current?.()
    })
  }

  const handleDeleteConfirm = (libraryId: string) => {
    void runAction(async (signal) => {
      await libraries.deleteLibrary(libraryId, signal)
      if (signal.aborted) return
      setConfirmDeleteId(null)
      if (selectedLibraryId === libraryId) onSelectLibrary(null)
      await reload(signal)
      if (isAborted(signal)) return
      onMutatedRef.current?.()
    })
  }

  const displayLibraryName = (name: string): string =>
    name === 'default-workspace' ? t('libraryDefaultName') : name

  const attachedIds = new Set(binding?.attachedLibraryIds ?? [])
  const defaultSelectOptions: readonly KnowledgeSelectOption[] = (binding?.attachedLibraryIds ?? [])
    .map((id) => {
      const lib = catalog.find(item => item.id === id)
      return lib === undefined ? null : { value: lib.id, label: displayLibraryName(lib.name) }
    })
    .filter((item): item is KnowledgeSelectOption => item !== null)

  const manageOptions: readonly KnowledgeSelectOption[] = catalog.map(lib => ({
    value: lib.id,
    label: `${displayLibraryName(lib.name)} (${t('libraryBadgeFiles', { files: lib.indexedFileCount, chunks: lib.totalChunks })})`,
  }))
  const inspected = catalog.find(item => item.id === selectedLibraryId) ?? null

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
                      <span className={css.hint}>{t('libraryBadgeFiles', { files: lib.indexedFileCount, chunks: lib.totalChunks })}</span>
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
            <KnowledgeSelectMenu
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
          <div className={css.cardHeader}>
            <div className={css.cardTitleGroup}>
              <h3>{t('librariesShelfTitle')}</h3>
              <p className={css.hint}>{t('libraryGlobalHint')}</p>
            </div>
            {inspected !== null && (
              <Tag tone="neutral" className={css.statusTag}>
                {t('libraryBadgeFiles', { files: inspected.indexedFileCount, chunks: inspected.totalChunks })}
              </Tag>
            )}
          </div>

          {catalog.length === 0 && !loading && (
            <p className={css.hint}>{t('libraryEmptyShelf')}</p>
          )}

          {manageOptions.length > 0 && (
            <div className={css.libraryControlRow}>
              <div className={css.librarySelectCol}>
                <KnowledgeSelectMenu
                  id="knowledge-manage-library-select"
                  label={t('libraryManageSelect')}
                  value={inspected?.id ?? ''}
                  disabled={busy || loading}
                  options={manageOptions}
                  onChange={(nextId) => {
                    setRenamingId(null)
                    setConfirmDeleteId(null)
                    onSelectLibrary(nextId || null)
                  }}
                />
              </div>
              {inspected !== null && renamingId !== inspected.id && (
                <div className={css.libraryInlineActions}>
                  <Button variant="outline" size="sm" disabled={busy} onClick={() => {
                    setConfirmDeleteId(null)
                    setRenamingId(inspected.id)
                    setRenameText(inspected.name)
                  }}>
                    {t('libraryRenameButton')}
                  </Button>
                  {confirmDeleteId !== inspected.id && (
                    <Button
                      variant="outline"
                      size="sm"
                      className={css.dangerButton}
                      disabled={busy}
                      onClick={() => { setConfirmDeleteId(inspected.id) }}
                    >
                      {t('libraryDeleteButton')}
                    </Button>
                  )}
                </div>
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
                  if (isKnowledgeImeComposing(event)) return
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
                onClick={() => { handleRenameSubmit(inspected.id) }}
              >
                {t('libraryRenameSave')}
              </Button>
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => { setRenamingId(null) }}>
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
                  onClick={() => { handleDeleteConfirm(inspected.id) }}
                >
                  {t('fileRemoveConfirm')}
                </Button>
                <Button variant="ghost" size="sm" disabled={busy} onClick={() => { setConfirmDeleteId(null) }}>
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
                  if (isKnowledgeImeComposing(event)) return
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
      )}

      {error !== null && (
        <div className={css.feedback}>
          <p role="alert" className={css.error}>{error}</p>
          <Button variant="ghost" size="sm" onClick={() => { setError(null) }}>{t('dismissError')}</Button>
        </div>
      )}
    </section>
  )
}
