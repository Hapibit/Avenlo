/** Bind/unbind arbitrary local folders to a standalone RAGLite library and trigger delta sync. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import { isImeComposing } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { Button, StateDot } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import css from './KnowledgeSettingsPage.module.css'
import { formatKnowledgeError, type NS } from './locales.ts'
import type { KnowledgeLibraryActions } from './remote.ts'

/** Props for {@link LinkedFoldersSection}. */
export interface LinkedFoldersSectionProps {
  readonly libraryId: string
  readonly initialFolders?: readonly string[]
  readonly listLinkedFolders?: KnowledgeLibraryActions['listLinkedFolders']
  readonly linkLibraryFolder: NonNullable<KnowledgeLibraryActions['linkLibraryFolder']>
  readonly unlinkLibraryFolder: NonNullable<KnowledgeLibraryActions['unlinkLibraryFolder']>
  readonly onResync?: () => Promise<void>
  readonly resyncing?: boolean
  readonly onMutated: () => void
  readonly t: PropsLocale<typeof NS>['t']
}

/**
 * Owner controls to attach/detach arbitrary local directories to a library and inspect live watch status.
 * @param props - Target library ID, folder CRUD RPC callbacks, resync trigger, and locale dictionary.
 * @returns Accessible settings section managing linked folders and auto-watch status.
 */
export function LinkedFoldersSection({
  libraryId,
  initialFolders,
  listLinkedFolders,
  linkLibraryFolder,
  unlinkLibraryFolder,
  onResync,
  resyncing = false,
  onMutated,
  t,
}: LinkedFoldersSectionProps): React.JSX.Element {
  const [folders, setFolders] = useState<readonly string[]>(() => initialFolders ?? [])
  const [inputPath, setInputPath] = useState('')
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const mutationAbort = useRef<AbortController | undefined>(undefined)
  const mountedRef = useRef(true)

  useEffect(() => {
    if (initialFolders !== undefined) {
      setFolders(initialFolders)
    }
  }, [initialFolders])

  useEffect(() => {
    mountedRef.current = true
    const controller = new AbortController()
    if (listLinkedFolders !== undefined) {
      void listLinkedFolders(libraryId, controller.signal)
        .then((next) => {
          if (!controller.signal.aborted && mountedRef.current) {
            setFolders(next)
          }
        })
        .catch((err: unknown) => {
          if (!controller.signal.aborted && mountedRef.current) {
            setError(formatKnowledgeError(err, t))
          }
        })
    }
    return () => {
      mountedRef.current = false
      controller.abort()
      mutationAbort.current?.abort()
      mutationAbort.current = undefined
    }
  }, [libraryId, listLinkedFolders, t])

  const runMutation = async (key: string, action: (signal: AbortSignal) => Promise<void>): Promise<void> => {
    if (busyAction !== null) return
    const controller = new AbortController()
    mutationAbort.current = controller
    setBusyAction(key)
    setError(null)
    setNotice(null)
    try {
      await action(controller.signal)
    } catch (err) {
      if (!controller.signal.aborted && mountedRef.current) {
        setError(formatKnowledgeError(err, t))
      }
    } finally {
      if (mutationAbort.current === controller) {
        mutationAbort.current = undefined
        if (mountedRef.current) setBusyAction(null)
      }
    }
  }

  const handleLink = async (): Promise<void> => {
    const trimmed = inputPath.trim()
    if (trimmed === '') return
    await runMutation('add', async (signal) => {
      const updated = await linkLibraryFolder(libraryId, trimmed, signal)
      if (!signal.aborted && mountedRef.current) {
        setFolders(updated)
        setInputPath('')
        setNotice(t('linkedFoldersSyncedNotice', { count: updated.length }))
        onMutated()
      }
    })
  }

  const handleUnlink = async (folderPath: string): Promise<void> => {
    await runMutation(`unlink:${folderPath}`, async (signal) => {
      const updated = await unlinkLibraryFolder(libraryId, folderPath, signal)
      if (!signal.aborted && mountedRef.current) {
        setFolders(updated)
        setNotice(t('linkedFoldersUnlinkedNotice', { path: folderPath }))
        onMutated()
      }
    })
  }

  const adding = busyAction === 'add'
  const busy = busyAction !== null || resyncing
  const handleLinkClick = useCallback((): void => { void handleLink() }, [handleLink])
  const handleResyncClick = useCallback((): void => { void onResync?.() }, [onResync])
  const handleUnlinkClick = useCallback((folderPath: string): void => { void handleUnlink(folderPath) }, [handleUnlink])

  return (
    <section className={css.linkedFoldersBox} aria-label={t('linkedFoldersTitle')} data-avenlo-kb-linked-folders="">
      <div className={css.secondaryHeader}>
        <h3>{t('linkedFoldersTitle')}</h3>
        <p className={css.hint}>{t(folders.length === 0 ? 'linkedFoldersEmpty' : 'linkedFoldersHint')}</p>
      </div>
      <div className={css.inlineCreateRow}>
        <input
          type="text"
          className={css.textInput}
          value={inputPath}
          disabled={busy}
          aria-label={t('linkedFoldersInputLabel')}
          placeholder={t('linkedFoldersPlaceholder')}
          data-avenlo-kb-folder-input=""
          onChange={(event) => {
            setInputPath(event.currentTarget.value)
            setError(null)
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !isImeComposing(event.nativeEvent)) {
              event.preventDefault()
              void handleLink()
            }
          }}
        />
        <Button
          variant="outline"
          size="sm"
          disabled={busy || inputPath.trim() === ''}
          data-avenlo-kb-folder-add=""
          onClick={handleLinkClick}
        >
          {t(adding ? 'linkedFoldersAdding' : 'linkedFoldersAdd')}
        </Button>
        {onResync !== undefined && folders.length > 0 && (
          <Button
            variant="ghost"
            size="sm"
            disabled={busy}
            data-avenlo-kb-folder-resync=""
            onClick={handleResyncClick}
          >
            {t(resyncing ? 'linkedFoldersResyncing' : 'linkedFoldersResync')}
          </Button>
        )}
      </div>

      {folders.length > 0 && (
        <>
          <div className={css.watchIndicator} data-avenlo-kb-watch-active="">
            <StateDot state="done" size={8} />
            <span>{t('linkedFoldersWatching')}</span>
          </div>
          <ul className={css.linkedFolderList} data-avenlo-kb-folder-list="">
            {folders.map(folderPath => (
              <LinkedFolderRow
                key={folderPath}
                folderPath={folderPath}
                busy={busy}
                onUnlink={handleUnlinkClick}
                removeLabel={t('linkedFoldersRemove')}
              />
            ))}
          </ul>
        </>
      )}

      {notice !== null && <p role="status" className={css.hint}>{notice}</p>}
      {error !== null && <p role="alert" className={css.error}>{error}</p>}
    </section>
  )
}

function LinkedFolderRow({
  folderPath,
  busy,
  onUnlink,
  removeLabel,
}: {
  readonly folderPath: string
  readonly busy: boolean
  readonly onUnlink: (folderPath: string) => void
  readonly removeLabel: string
}): React.JSX.Element {
  const handleClick = useCallback((): void => { onUnlink(folderPath) }, [folderPath, onUnlink])
  return (
    <li className={css.linkedFolderItem}>
      <code className={css.linkedFolderPath}>{folderPath}</code>
      <Button
        variant="ghost"
        size="sm"
        disabled={busy}
        data-avenlo-kb-folder-unlink={folderPath}
        onClick={handleClick}
      >
        {removeLabel}
      </Button>
    </li>
  )
}
