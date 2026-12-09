/** Workspace knowledge management rendered inline in the system settings panel. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import type { WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {
  KnowledgeFileDetail,
  KnowledgeFilePage,
  KnowledgeStatus,
  KnowledgeSyncSummary,
  WorkspaceLibraryBinding,
} from '@deepseek-ai/dsh-avenlo-knowledge/types'
import { Button, PathLabel, StateDot, Tag, fileSizeText, type StateDotState } from '@deepseek-ai/dsh-client-ui-primitives'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { KnowledgeIndexSearch } from './KnowledgeIndexSearch.tsx'
import { KnowledgeEmbeddingSettings } from './KnowledgeEmbeddingSettings.tsx'
import { KnowledgeLibraryManager } from './KnowledgeLibraryManager.tsx'
import { KnowledgeOcrSettings } from './KnowledgeOcrSettings.tsx'
import { KnowledgeRerankSettings } from './KnowledgeRerankSettings.tsx'
import { KnowledgeSelectMenu, type KnowledgeSelectOption } from './KnowledgeSelectMenu.tsx'
import { KnowledgeUpload } from './KnowledgeUpload.tsx'
import { KnowledgeFileActions } from './KnowledgeFileActions.tsx'
import { KNOWLEDGE_REVISION_ID } from './knowledge-citation.ts'
import type { EmbeddingSettingsState } from './embedding-settings.ts'
import { RagflowSettings } from './RagflowSettings.tsx'
import css from './KnowledgeSettingsPage.module.css'
import { formatKnowledgeError, type KnowledgeUiKey, type NS } from './locales.ts'
import type { KnowledgeLibraryActions, KnowledgeSettingsInjected } from './remote.ts'

type CompleteSettingsInjected = Omit<KnowledgeSettingsInjected, 'hooks'> & {
  readonly hooks: Required<KnowledgeSettingsInjected['hooks']>
}
type SettingsInjectedProps = Omit<InjectFace<CompleteSettingsInjected>, 'useOcrSettings' | 'useRerankSettings'> & {
  readonly useOcrSettings?: InjectFace<CompleteSettingsInjected>['useOcrSettings']
  readonly useRerankSettings?: InjectFace<CompleteSettingsInjected>['useRerankSettings']
}

/** Runtime settings hooks, localized strings, and owner-only workspace actions. */
export type KnowledgeSettingsProps = Pick<PropsRuntime<'settings.section'>, 'useWorkspaces'>
  & PropsLocale<typeof NS> & SettingsInjectedProps

type Translator = KnowledgeSettingsProps['t']
type SelectedProps = Omit<
  KnowledgeSettingsProps,
  | 'useWorkspaces'
  | 'useSettingsSession'
  | 'embedding'
  | 'useEmbeddingSettings'
  | 'discoverLocalEmbeddings'
  | 'testEmbeddingConnection'
  | 'rerank'
  | 'useRerankSettings'
  | 'ocr'
  | 'useOcrSettings'
  | 'inspectLocalPdfOcr'
  | 'localPdfOcrStatus'
>
type EmbeddingProps = Pick<
  KnowledgeSettingsProps,
  'embedding' | 'useEmbeddingSettings' | 'discoverLocalEmbeddings' | 'testEmbeddingConnection'
>
type RerankProps = Pick<KnowledgeSettingsProps, 'rerank' | 'useRerankSettings'>
type OcrProps = Pick<KnowledgeSettingsProps, 'ocr' | 'useOcrSettings' | 'inspectLocalPdfOcr' | 'localPdfOcrStatus'>

const PAGE_SIZE = 25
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

function formatSyncTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return new Intl.DateTimeFormat(undefined, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(date)
}

/**
 * Manage registered workspace indexes even when the current Session has never opened.
 * @param props - Settings runtime hooks, localized strings and workspace-scoped actions.
 * @returns Inline settings cards for workspace selection, document import, file details, and retrieval settings.
 */
export function KnowledgeSettings({
  useWorkspaces,
  useSettingsSession,
  embedding,
  useEmbeddingSettings,
  discoverLocalEmbeddings,
  testEmbeddingConnection,
  rerank,
  useRerankSettings,
  ocr,
  useOcrSettings,
  inspectLocalPdfOcr,
  localPdfOcrStatus,
  ...actions
}: KnowledgeSettingsProps): React.JSX.Element {
  const sessionId = useSettingsSession(id => id)
  const workspaces = useWorkspaces(snapshot => snapshot.items)
  const workspacePhase = useWorkspaces(snapshot => snapshot.phase)
  const workspaceError = useWorkspaces(snapshot => snapshot.error)
  const embeddingMode = useEmbeddingSettings(snapshot => snapshot.savedMode ?? snapshot.mode)
  const authorizedWorkspaceIds = useEmbeddingSettings(snapshot => snapshot.savedWorkspaceIds ?? snapshot.workspaceIds)
  const [ragflowActive, setRagflowActive] = useState(false)
  const [backendRevision, setBackendRevision] = useState(0)
  const [selectedLibraryId, setSelectedLibraryId] = useState<string | null>(null)
  const [binding, setBinding] = useState<WorkspaceLibraryBinding | null>(null)
  const [libraryRefresh, setLibraryRefresh] = useState(0)
  const current = sessionId === undefined ? undefined : workspaces.find(workspace => workspace.sessionIds.some(id => id === sessionId))
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string>(current?.workspaceId ?? '')
  const prevDefaultIdRef = useRef<string>(current?.workspaceId ?? '')
  const currentWorkspaceId = current?.workspaceId ?? ''
  useEffect(() => {
    if (prevDefaultIdRef.current !== currentWorkspaceId) {
      prevDefaultIdRef.current = currentWorkspaceId
      setActiveWorkspaceId(currentWorkspaceId)
      setBinding(null)
    }
  }, [currentWorkspaceId])
  const bumpLibraries = useCallback(() => { setLibraryRefresh(value => value + 1) }, [])
  const noopBinding = useCallback((_next: WorkspaceLibraryBinding | null) => {}, [])
  useEffect(() => actions.subscribeReset?.(bumpLibraries), [actions.subscribeReset, bumpLibraries])

  const rerankProps: RerankProps = rerank !== undefined && useRerankSettings !== undefined ? { rerank, useRerankSettings } : {}
  const ocrProps: OcrProps = ocr !== undefined && useOcrSettings !== undefined
    ? {
      ocr,
      useOcrSettings,
      ...(inspectLocalPdfOcr === undefined ? {} : { inspectLocalPdfOcr }),
      ...(localPdfOcrStatus === undefined ? {} : { localPdfOcrStatus }),
    }
    : {}
  const { t } = actions
  const libs = ragflowActive ? undefined : actions.libraries
  const activeWorkspace = workspaces.find(item => item.workspaceId === activeWorkspaceId)
  const attachedWorkspaceId = selectedLibraryId !== null
    && activeWorkspace !== undefined
    && (binding?.attachedLibraryIds.includes(selectedLibraryId) ?? false)
    ? activeWorkspace.workspaceId
    : undefined

  return (
    <section className={css.page} aria-label={t('settingsTitle')}>
      <header className={css.pageHeader}>
        <h2>{t('settingsTitle')}</h2>
      </header>
      {workspaceError !== null && <p role="alert" className={css.error}>{t('workspaceListUnavailable')}</p>}
      {libs !== undefined ? (
        <>
          <KnowledgeLibraryManager
            section="shelf"
            libraries={libs}
            selectedLibraryId={selectedLibraryId}
            refreshToken={libraryRefresh}
            onSelectLibrary={setSelectedLibraryId}
            onBindingUpdated={noopBinding}
            onCatalogMutated={bumpLibraries}
            t={t}
          />
          {selectedLibraryId !== null && (
            <LibraryDetails
              key={JSON.stringify([selectedLibraryId, backendRevision])}
              libraryId={selectedLibraryId}
              {...(attachedWorkspaceId === undefined ? {} : { workspaceId: attachedWorkspaceId })}
              libraries={libs}
              uploadWorkspaceFile={actions.uploadWorkspaceFile}
              renderOriginal={actions.renderOriginal}
              subscribeReset={actions.subscribeReset}
              embeddingMode={embeddingMode}
              authorizedWorkspaceIds={authorizedWorkspaceIds}
              onLibraryMutated={bumpLibraries}
              t={t}
            />
          )}
          <section className={css.secondarySection} aria-label={t('workspaceScopeSectionTitle')}>
            <div className={css.secondaryHeader}>
              <h3 className={css.secondaryTitle}>{t('workspaceScopeSectionTitle')}</h3>
              <p className={css.callout}>{t('workspaceScopeSectionHint')}</p>
            </div>
            {workspaces.length > 0 ? (
              <WorkspaceScopeSection
                key={currentWorkspaceId}
                defaultId={currentWorkspaceId}
                workspaces={workspaces}
                libraries={libs}
                selectedLibraryId={selectedLibraryId}
                libraryRefresh={libraryRefresh}
                onSelectLibrary={setSelectedLibraryId}
                onBindingUpdated={setBinding}
                onWorkspaceIdChange={setActiveWorkspaceId}
                onCatalogMutated={bumpLibraries}
                t={t}
              />
            ) : (
              workspaceError === null && (
                <p role="status" className={css.callout}>{t(workspacePhase === 'ready' ? 'openWorkspaceHelp' : 'loadingWorkspaces')}</p>
              )
            )}
          </section>
          <div className={css.engineSection}>
            <h3 className={css.engineSectionTitle}>{t('engineSectionHeading')}</h3>
            <RagflowSettings
              controls={actions.ragflow}
              {...(activeWorkspace === undefined ? {} : { workspaceId: activeWorkspace.workspaceId })}
              t={t}
              onActiveChange={setRagflowActive}
              onChanged={() => { setBackendRevision(value => value + 1) }}
            >
              <KnowledgeEmbeddingSettings
                embedding={embedding}
                useEmbeddingSettings={useEmbeddingSettings}
                {...(discoverLocalEmbeddings === undefined ? {} : { discoverLocalEmbeddings })}
                {...(testEmbeddingConnection === undefined ? {} : { testEmbeddingConnection })}
                t={t}
                {...(activeWorkspace === undefined ? {} : { workspace: activeWorkspace })}
              />
              {rerank !== undefined && useRerankSettings !== undefined && (
                <KnowledgeRerankSettings
                  rerank={rerank}
                  useRerankSettings={useRerankSettings}
                  t={t}
                  {...(activeWorkspace === undefined ? {} : { workspace: activeWorkspace })}
                />
              )}
              {ocr !== undefined && useOcrSettings !== undefined && (
                <KnowledgeOcrSettings
                  ocr={ocr}
                  useOcrSettings={useOcrSettings}
                  {...(inspectLocalPdfOcr === undefined ? {} : { inspectOcr: inspectLocalPdfOcr })}
                  {...(localPdfOcrStatus === undefined ? {} : { fetchOcrStatus: localPdfOcrStatus })}
                  t={t}
                />
              )}
            </RagflowSettings>
          </div>
        </>
      ) : workspaces.length > 0 ? (
        <WorkspaceSelection
          key={currentWorkspaceId}
          defaultId={currentWorkspaceId}
          workspaces={workspaces}
          embeddingMode={embeddingMode}
          authorizedWorkspaceIds={authorizedWorkspaceIds}
          embedding={embedding}
          useEmbeddingSettings={useEmbeddingSettings}
          {...(discoverLocalEmbeddings === undefined ? {} : { discoverLocalEmbeddings })}
          {...(testEmbeddingConnection === undefined ? {} : { testEmbeddingConnection })}
          onRagflowActiveChange={setRagflowActive}
          {...rerankProps}
          {...ocrProps}
          {...actions}
        />
      ) : (
        <>
          {workspaceError === null && (
            <p role="status" className={css.callout}>{t(workspacePhase === 'ready' ? 'openWorkspaceHelp' : 'loadingWorkspaces')}</p>
          )}
          <div className={css.engineSection}>
            <h3 className={css.engineSectionTitle}>{t('engineSectionHeading')}</h3>
            <RagflowSettings
              controls={actions.ragflow}
              t={t}
              onActiveChange={setRagflowActive}
              onChanged={() => { setBackendRevision(value => value + 1) }}
            >
              <KnowledgeEmbeddingSettings
                embedding={embedding}
                useEmbeddingSettings={useEmbeddingSettings}
                {...(discoverLocalEmbeddings === undefined ? {} : { discoverLocalEmbeddings })}
                {...(testEmbeddingConnection === undefined ? {} : { testEmbeddingConnection })}
                t={t}
              />
              {rerank !== undefined && useRerankSettings !== undefined && (
                <KnowledgeRerankSettings rerank={rerank} useRerankSettings={useRerankSettings} t={t} />
              )}
              {ocr !== undefined && useOcrSettings !== undefined && (
                <KnowledgeOcrSettings
                  ocr={ocr}
                  useOcrSettings={useOcrSettings}
                  {...(inspectLocalPdfOcr === undefined ? {} : { inspectOcr: inspectLocalPdfOcr })}
                  {...(localPdfOcrStatus === undefined ? {} : { fetchOcrStatus: localPdfOcrStatus })}
                  t={t}
                />
              )}
            </RagflowSettings>
          </div>
        </>
      )}
    </section>
  )
}

function WorkspaceScopeSection({
  defaultId,
  workspaces,
  libraries,
  selectedLibraryId,
  libraryRefresh,
  onSelectLibrary,
  onBindingUpdated,
  onWorkspaceIdChange,
  onCatalogMutated,
  t,
}: {
  readonly defaultId: string
  readonly workspaces: readonly WorkspaceView[]
  readonly libraries: KnowledgeLibraryActions
  readonly selectedLibraryId: string | null
  readonly libraryRefresh: number
  readonly onSelectLibrary: (libraryId: string | null) => void
  readonly onBindingUpdated: (binding: WorkspaceLibraryBinding | null) => void
  readonly onWorkspaceIdChange: (workspaceId: string) => void
  readonly onCatalogMutated?: () => void
  readonly t: Translator
}): React.JSX.Element {
  const [selection, setSelection] = useState(defaultId)
  const workspace = workspaces.find(item => item.workspaceId === selection)
  const workspaceOptions: readonly KnowledgeSelectOption[] = [
    { value: '', label: t('registeredWorkspaces') },
    ...workspaces.map(item => ({ value: item.workspaceId, label: item.title })),
  ]
  const pick = (next: string) => {
    setSelection(next)
    onBindingUpdated(null)
    onWorkspaceIdChange(next)
  }

  return (
    <>
      <section className={css.card} aria-label={t('registeredWorkspaces')}>
        <KnowledgeSelectMenu
          id="knowledge-workspace-select"
          label={t('selectWorkspace')}
          value={workspace?.workspaceId ?? ''}
          options={workspaceOptions}
          onChange={pick}
        />
        {workspace === undefined ? (
          <ul className={css.workspaceList}>
            {workspaces.map(item => (
              <li key={item.workspaceId}>
                <button type="button" className={css.workspaceButton} onClick={() => { pick(item.workspaceId) }}>
                  <span className={css.workspaceTitle}>{item.title}</span>
                  <PathLabel path={item.path} className={css.workspacePath} />
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <div className={css.selectedPathRow} title={workspace.path}>
            <span className={css.selectedPathPrefix}>{t('workspacePathLine', { path: '' })}</span>
            <PathLabel path={workspace.path} className={css.workspacePath} />
          </div>
        )}
      </section>
      {workspace !== undefined && (
        <KnowledgeLibraryManager
          key={workspace.workspaceId}
          section="binding"
          workspaceId={workspace.workspaceId}
          libraries={libraries}
          selectedLibraryId={selectedLibraryId}
          refreshToken={libraryRefresh}
          onSelectLibrary={onSelectLibrary}
          onBindingUpdated={onBindingUpdated}
          {...(onCatalogMutated === undefined ? {} : { onCatalogMutated })}
          t={t}
        />
      )}
    </>
  )
}

function WorkspaceSelection({
  defaultId,
  workspaces,
  embeddingMode,
  authorizedWorkspaceIds,
  embedding,
  useEmbeddingSettings,
  discoverLocalEmbeddings,
  testEmbeddingConnection,
  rerank,
  useRerankSettings,
  ocr,
  useOcrSettings,
  inspectLocalPdfOcr,
  localPdfOcrStatus,
  onRagflowActiveChange,
  ...actions
}: SelectedProps & EmbeddingProps & RerankProps & OcrProps & {
  readonly defaultId: string
  readonly workspaces: readonly WorkspaceView[]
  readonly embeddingMode: EmbeddingSettingsState['mode']
  readonly authorizedWorkspaceIds: readonly string[]
  readonly onRagflowActiveChange: (active: boolean) => void
}): React.JSX.Element {
  const [selection, setSelection] = useState(defaultId)
  const [backendRevision, setBackendRevision] = useState(0)
  const workspace = workspaces.find(item => item.workspaceId === selection)
  const { t } = actions
  const workspaceOptions: readonly KnowledgeSelectOption[] = [
    { value: '', label: t('registeredWorkspaces') },
    ...workspaces.map(item => ({ value: item.workspaceId, label: item.title })),
  ]

  return (
    <>
      <section className={css.card} aria-label={t('registeredWorkspaces')}>
        <KnowledgeSelectMenu
          id="knowledge-workspace-select"
          label={t('selectWorkspace')}
          value={workspace?.workspaceId ?? ''}
          options={workspaceOptions}
          onChange={(next) => { setSelection(next) }}
        />
        {workspace === undefined ? (
          <ul className={css.workspaceList}>
            {workspaces.map(item => (
              <li key={item.workspaceId}>
                <button type="button" className={css.workspaceButton} onClick={() => { setSelection(item.workspaceId) }}>
                  <span className={css.workspaceTitle}>{item.title}</span>
                  <PathLabel path={item.path} className={css.workspacePath} />
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <div className={css.selectedPathRow} title={workspace.path}>
            <span className={css.selectedPathPrefix}>{t('workspacePathLine', { path: '' })}</span>
            <PathLabel path={workspace.path} className={css.workspacePath} />
          </div>
        )}
      </section>
      {workspace !== undefined && (
        <WorkspaceDetails
          key={JSON.stringify([workspace.workspaceId, workspace.path, backendRevision])}
          workspaceId={workspace.workspaceId}
          embeddingMode={embeddingMode}
          authorizedWorkspaceIds={authorizedWorkspaceIds}
          {...actions}
        />
      )}
      <div className={css.engineSection}>
        <h3 className={css.engineSectionTitle}>{t('engineSectionHeading')}</h3>
        <RagflowSettings controls={actions.ragflow} workspaceId={workspace?.workspaceId} t={t}
          onActiveChange={onRagflowActiveChange}
          onChanged={() => { setBackendRevision(value => value + 1) }}>
          <KnowledgeEmbeddingSettings
            embedding={embedding}
            useEmbeddingSettings={useEmbeddingSettings}
            {...(discoverLocalEmbeddings === undefined ? {} : { discoverLocalEmbeddings })}
            {...(testEmbeddingConnection === undefined ? {} : { testEmbeddingConnection })}
            t={t}
            {...(workspace === undefined ? {} : { workspace })}
          />
          {rerank !== undefined && useRerankSettings !== undefined && (
            <KnowledgeRerankSettings
              rerank={rerank}
              useRerankSettings={useRerankSettings}
              t={t}
              {...(workspace === undefined ? {} : { workspace })}
            />
          )}
          {ocr !== undefined && useOcrSettings !== undefined && (
            <KnowledgeOcrSettings
              ocr={ocr}
              useOcrSettings={useOcrSettings}
              {...(inspectLocalPdfOcr === undefined ? {} : { inspectOcr: inspectLocalPdfOcr })}
              {...(localPdfOcrStatus === undefined ? {} : { fetchOcrStatus: localPdfOcrStatus })}
              t={t}
            />
          )}
        </RagflowSettings>
      </div>
    </>
  )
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

const CONFLICT_SCAN_PAGE_SIZE = 100
const CONFLICT_SCAN_MAX_PAGES = 20

async function findExistingRevisionAcrossPages(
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

function LibraryDetails({
  libraryId,
  workspaceId,
  libraries,
  uploadWorkspaceFile,
  renderOriginal,
  subscribeReset,
  embeddingMode,
  authorizedWorkspaceIds,
  onLibraryMutated,
  t,
}: {
  readonly libraryId: string
  readonly workspaceId?: WorkspaceView['workspaceId']
  readonly libraries: KnowledgeLibraryActions
  readonly uploadWorkspaceFile: SelectedProps['uploadWorkspaceFile']
  readonly renderOriginal: SelectedProps['renderOriginal']
  readonly subscribeReset: SelectedProps['subscribeReset']
  readonly embeddingMode: EmbeddingSettingsState['mode']
  readonly authorizedWorkspaceIds: readonly string[]
  readonly onLibraryMutated: () => void
  readonly t: Translator
}): React.JSX.Element {
  const [status, setStatus] = useState<KnowledgeStatus | null>(null)
  const [statusError, setStatusError] = useState<string | null>(null)
  const [refresh, setRefresh] = useState(0)
  const [fileRefresh, setFileRefresh] = useState(0)
  const [syncing, setSyncing] = useState(false)
  const [summary, setSummary] = useState<KnowledgeSyncSummary | null>(null)
  const [syncError, setSyncError] = useState<string | null>(null)
  const [loadedItems, setLoadedItems] = useState<readonly KnowledgeFileDetail[]>([])
  const [searchExpanded, setSearchExpanded] = useState(false)
  const syncRequest = useRef<AbortController | undefined>(undefined)
  const retry = useCallback(() => { setRefresh(value => value + 1) }, [])
  const refreshAfterUpload = useCallback(() => {
    setFileRefresh(value => value + 1)
    retry()
    onLibraryMutated()
  }, [onLibraryMutated, retry])

  useEffect(() => {
    const request = new AbortController()
    const { signal } = request
    void (async () => {
      try {
        const value = await libraries.libraryStatus(libraryId, signal)
        if (!signal.aborted) {
          setStatus(value)
          setStatusError(null)
        }
      } catch (error) {
        if (!signal.aborted) setStatusError(formatKnowledgeError(error, t))
      }
    })()
    return () => { request.abort() }
  }, [libraries, libraryId, refresh, t])
  useEffect(() => subscribeReset?.(retry), [retry, subscribeReset])
  useEffect(() => () => {
    syncRequest.current?.abort()
    syncRequest.current = undefined
  }, [])

  const sync = async (): Promise<void> => {
    if (syncRequest.current !== undefined) return
    const request = new AbortController()
    syncRequest.current = request
    setSyncing(true)
    setSummary(null)
    setSyncError(null)
    try {
      const result = await libraries.syncLibrary(libraryId, workspaceId, request.signal)
      if (!request.signal.aborted) {
        setSummary(result)
        refreshAfterUpload()
      }
    } catch (error) {
      if (!request.signal.aborted) setSyncError(formatKnowledgeError(error, t))
    } finally {
      if (syncRequest.current === request) {
        syncRequest.current = undefined
        setSyncing(false)
      }
    }
  }

  const loadFiles = useCallback(
    (offset: number, limit: number, signal: AbortSignal) => libraries.libraryFiles(libraryId, offset, limit, signal),
    [libraries, libraryId],
  )
  const searchLib = useCallback(
    (_id: string, query: string, signal: AbortSignal, filter?: import('@deepseek-ai/dsh-avenlo-knowledge/types').KnowledgeSearchFilter) =>
      libraries.searchLibrary(libraryId, query, signal, filter, workspaceId),
    [libraries, libraryId, workspaceId],
  )
  const resolveExistingFile = useCallback(
    (fileName: string, signal: AbortSignal) => findExistingRevisionAcrossPages(loadedItems, loadFiles, fileName, signal),
    [loadFiles, loadedItems],
  )
  const syncNotice = summary === null ? null : t('syncDoneNotice', {
    added: summary.added.length, updated: summary.updated.length, removed: summary.removed.length,
  })
  const accessible = status !== null && statusError === null

  return (
    <>
      <KnowledgeUpload
        workspaceId={workspaceId ?? ''}
        libraryId={libraryId}
        uploadWorkspaceFile={uploadWorkspaceFile}
        resolveExistingFile={resolveExistingFile}
        onSettled={refreshAfterUpload}
        t={t}
      />
      <section className={css.card} aria-label={t('indexOverview')}>
        <div className={css.cardHeader}>
          <h3>{t('indexOverview')}</h3>
          <Button variant="outline" size="sm" disabled={syncing || !accessible} onClick={() => { void sync() }}>
            {t(syncing ? 'syncingButton' : 'syncButton')}
          </Button>
        </div>
        {status !== null && (
          <div className={css.overviewSummary}>
            <p className={css.overviewPrimary}>{t('indexedSummary', { files: status.indexedFileCount, chunks: status.totalChunks })}</p>
            <p className={css.hint}>{status.lastSyncedAt === null ? t('neverSynced') : t('lastSyncedLabel', { time: formatSyncTime(status.lastSyncedAt) })}</p>
            {status.ocrRequiredFiles.length > 0 && <p className={css.hint}>{t('ocrSectionTitle', { count: status.ocrRequiredFiles.length })}</p>}
            {status.errorFiles.length > 0 && <p className={css.hint}>{t('indexErrors', { count: status.errorFiles.length })}</p>}
            {status.skippedLargeFiles > 0 && <p className={css.hint}>{t('skippedLargeLabel', { count: status.skippedLargeFiles })}</p>}
          </div>
        )}
        {status === null && statusError === null && <p role="status" className={css.hint}>{t('loadingIndex')}</p>}
        {statusError !== null && <div className={css.feedback}>
          <p role="alert" className={css.error}>{statusError === '' ? t('statusUnavailable') : statusError}</p>
          <div className={css.actions}>
            <Button variant="outline" size="sm" onClick={retry}>{t('retryStatus')}</Button>
            <Button variant="ghost" size="sm" onClick={() => { setStatusError(null) }}>{t('dismissError')}</Button>
          </div>
        </div>}
        {syncNotice !== null && <p role="status" className={css.hint}>{syncNotice}</p>}
        {summary?.bailianEmbeddingFailed === true && <p role="alert" className={css.error}>{t('embeddingBailianFailed')}</p>}
        {syncError !== null && (
          <div className={css.feedback}>
            <p role="alert" className={css.error}>{syncError}</p>
            <Button variant="ghost" size="sm" onClick={() => { setSyncError(null) }}>{t('dismissError')}</Button>
          </div>
        )}
      </section>
      {accessible && (
        <FileDetails
          revision={`${status.lastSyncedAt ?? ''}:${fileRefresh}`}
          workspaceId={workspaceId ?? ''}
          libraryId={libraryId}
          loadFiles={loadFiles}
          embeddingAuthorized={
            embeddingMode === 'local'
            || (embeddingMode === 'bailian' && workspaceId !== undefined && authorizedWorkspaceIds.includes(workspaceId))
          }
          onItemsLoaded={setLoadedItems}
          t={t}
          actions={{
            uploadWorkspaceFile,
            removeLibraryOriginal: libraries.removeLibraryOriginal,
            onSettled: refreshAfterUpload,
          }}
        />
      )}
      {accessible && (status.lastSyncedAt !== null || status.indexedFileCount > 0) && (
        <section className={css.card} aria-label={t('searchIndex')}>
          <div className={css.cardHeader}>
            <h3>{t('searchIndex')}</h3>
            <Button variant="outline" size="sm" onClick={() => { setSearchExpanded(value => !value) }}>
              {t(searchExpanded ? 'searchIndexCollapse' : 'searchIndexExpand')}
            </Button>
          </div>
          {searchExpanded && (
            <KnowledgeIndexSearch
              key={fileRefresh}
              targetId={libraryId}
              targetLibraryId={libraryId}
              citationWorkspaceId={workspaceId ?? ''}
              search={searchLib}
              t={t}
              inline
              {...(renderOriginal === undefined ? {} : { renderOriginal })}
            />
          )}
        </section>
      )}
    </>
  )
}

function WorkspaceDetails({
  workspaceId, embeddingMode, authorizedWorkspaceIds, workspaceStatus, watchWorkspaceStatus, subscribeReset, syncWorkspace,
  workspaceFiles, searchWorkspaceIndex, uploadWorkspaceFile, removeWorkspaceOriginal, renderOriginal, t,
}: SelectedProps & {
  readonly workspaceId: WorkspaceView['workspaceId']
  readonly embeddingMode: EmbeddingSettingsState['mode']
  readonly authorizedWorkspaceIds: readonly string[]
}): React.JSX.Element {
  const [status, setStatus] = useState<KnowledgeStatus | null>(null)
  const [statusLoaded, setStatusLoaded] = useState(false)
  const [statusError, setStatusError] = useState<string | null>(null)
  const [refresh, setRefresh] = useState(0)
  const [fileRefresh, setFileRefresh] = useState(0)
  const [syncing, setSyncing] = useState(false)
  const [summary, setSummary] = useState<KnowledgeSyncSummary | null>(null)
  const [syncError, setSyncError] = useState<string | null>(null)
  const [loadedItems, setLoadedItems] = useState<readonly KnowledgeFileDetail[]>([])
  const syncRequest = useRef<AbortController | undefined>(undefined)
  const retry = useCallback(() => { setRefresh(value => value + 1) }, [])
  const refreshAfterUpload = useCallback(() => {
    setFileRefresh(value => value + 1)
    retry()
  }, [retry])

  useEffect(() => {
    const request = new AbortController()
    const { signal } = request
    void (async () => {
      try {
        if (watchWorkspaceStatus === undefined) {
          const value = await workspaceStatus(workspaceId, signal)
          if (!signal.aborted) {
            setStatus(value)
            setStatusLoaded(true)
            setStatusError(null)
          }
          return
        }
        for await (const value of watchWorkspaceStatus(workspaceId, signal)) {
          if (signal.aborted) return
          setStatus(value)
          setStatusLoaded(true)
          setStatusError(null)
        }
        if (!signal.aborted) setStatusError('')
      } catch (error) {
        if (!signal.aborted) setStatusError(formatKnowledgeError(error, t))
      }
    })()
    return () => { request.abort() }
  }, [t, workspaceId, workspaceStatus, watchWorkspaceStatus, refresh])
  useEffect(() => subscribeReset?.(retry), [retry, subscribeReset])
  useEffect(() => () => {
    syncRequest.current?.abort()
    syncRequest.current = undefined
  }, [])

  const sync = async (): Promise<void> => {
    if (syncRequest.current !== undefined) return
    const request = new AbortController()
    syncRequest.current = request
    setSyncing(true)
    setSummary(null)
    setSyncError(null)
    try {
      const result = await syncWorkspace(workspaceId, undefined, request.signal)
      if (!request.signal.aborted) {
        setSummary(result)
        setFileRefresh(value => value + 1)
        if (watchWorkspaceStatus === undefined || statusError !== null) retry()
      }
    } catch (error) {
      if (!request.signal.aborted) setSyncError(formatKnowledgeError(error, t))
    } finally {
      if (syncRequest.current === request) {
        syncRequest.current = undefined
        setSyncing(false)
      }
    }
  }

  const loadFiles = useCallback(
    (offset: number, limit: number, signal: AbortSignal) => workspaceFiles(workspaceId, offset, limit, signal),
    [workspaceFiles, workspaceId],
  )
  const resolveExistingFile = useCallback(
    (fileName: string, signal: AbortSignal) => findExistingRevisionAcrossPages(loadedItems, loadFiles, fileName, signal),
    [loadFiles, loadedItems],
  )

  const remote = status?.ragflow
  const raglite = status?.raglite === true
  const accessible = status !== null && (remote === undefined || remote.state === 'ready')
  const syncNotice = summary === null ? null : summary.ragflow !== undefined ? t('ragflowRefreshed') : t('syncDoneNotice', {
    added: summary.added.length, updated: summary.updated.length, removed: summary.removed.length,
  })
  return (
    <>
      {(accessible || (statusLoaded && status === null && statusError === null)) &&
        <KnowledgeUpload workspaceId={workspaceId} uploadWorkspaceFile={uploadWorkspaceFile}
          resolveExistingFile={resolveExistingFile} onSettled={refreshAfterUpload} t={t} />}
      <section className={css.card} aria-label={t('indexOverview')}>
        <div className={css.cardHeader}>
          <h3>{t('indexOverview')}</h3>
          <Button variant="outline" size="sm" disabled={syncing || !accessible} onClick={() => { void sync() }}>
            {t(syncing ? 'syncingButton' : 'syncButton')}
          </Button>
        </div>
        {status !== null && (
          <div className={css.hintGroup}>
            {remote === undefined ? <>
              <p className={css.hint}>{t('indexedSummary', { files: status.indexedFileCount, chunks: status.totalChunks })}</p>
              <p className={css.hint}>{status.lastSyncedAt === null ? t('neverSynced') : t('lastSyncedLabel', { time: formatSyncTime(status.lastSyncedAt) })}</p>
            </> : remote.state === 'ready' ? <>
              <p className={css.hint}>{t('ragflowCounts', { files: remote.documentCount ?? 0, parsed: remote.parsedDocumentCount ?? 0, chunks: status.totalChunks })}</p>
              {remote.embeddingModel && <p className={css.hint}>{t('ragflowModel', { model: remote.embeddingModel })}</p>}
              {remote.embeddingProvider === 'other' && <p className={css.hint}>{t('ragflowOtherModel')}</p>}
            </> : <p role="status" className={css.hint}>{t(remote.state === 'unconfigured' ? 'ragflowUnconfigured' : remote.state === 'unbound' ? 'ragflowUnbound' : 'ragflowUnavailable')}</p>}
            {status.ocrRequiredFiles.length > 0 && <p className={css.hint}>{t('ocrSectionTitle', { count: status.ocrRequiredFiles.length })}</p>}
            {status.errorFiles.length > 0 && <p className={css.hint}>{t('indexErrors', { count: status.errorFiles.length })}</p>}
            {status.skippedLargeFiles > 0 && <p className={css.hint}>{t('skippedLargeLabel', { count: status.skippedLargeFiles })}</p>}
          </div>
        )}
        {status === null && statusError === null && <p role="status" className={css.hint}>{t('loadingIndex')}</p>}
        {statusError !== null && <div className={css.feedback}>
          <p role="alert" className={css.error}>{statusError === '' ? t('statusUnavailable') : statusError}</p>
          <div className={css.actions}>
            <Button variant="outline" size="sm" onClick={retry}>{t('retryStatus')}</Button>
            <Button variant="ghost" size="sm" onClick={() => { setStatusError(null) }}>{t('dismissError')}</Button>
          </div>
        </div>}
        {syncNotice !== null && <p role="status" className={css.hint}>{syncNotice}</p>}
        {summary?.bailianEmbeddingFailed === true && <p role="alert" className={css.error}>{t('embeddingBailianFailed')}</p>}
        {syncError !== null && (
          <div className={css.feedback}>
            <p role="alert" className={css.error}>{syncError}</p>
            <Button variant="ghost" size="sm" onClick={() => { setSyncError(null) }}>{t('dismissError')}</Button>
          </div>
        )}
      </section>
      {accessible && (
        <FileDetails
          revision={`${status.lastSyncedAt ?? ''}:${remote?.documentCount ?? ''}:${remote?.fileRevision ?? ''}:${remote?.parsedDocumentCount ?? ''}:${fileRefresh}`}
          workspaceId={workspaceId}
          loadFiles={loadFiles}
          embeddingAuthorized={
            embeddingMode === 'local'
            || (embeddingMode === 'bailian' && authorizedWorkspaceIds.includes(workspaceId))
          }
          onItemsLoaded={setLoadedItems}
          t={t}
          actions={raglite && statusError === null
            ? { uploadWorkspaceFile, removeWorkspaceOriginal, onSettled: refreshAfterUpload }
            : undefined}
        />
      )}
      {accessible && (remote?.state === 'ready' || status.lastSyncedAt !== null) && (
        <section className={css.card} aria-label={t('searchIndex')}>
          <h3>{t('searchIndex')}</h3>
          <KnowledgeIndexSearch
            key={raglite ? fileRefresh : undefined}
            targetId={workspaceId}
            search={searchWorkspaceIndex}
            t={t}
            inline
            hidePathPrefix={remote !== undefined}
            {...(!raglite || statusError !== null || renderOriginal === undefined
              ? {} : { renderOriginal })}
          />
        </section>
      )}
    </>
  )
}

function FileDetails({
  workspaceId, libraryId, loadFiles, revision, embeddingAuthorized, onItemsLoaded, actions, t,
}: {
  readonly workspaceId: Parameters<SelectedProps['uploadWorkspaceFile']>[0]
  readonly libraryId?: string
  readonly loadFiles: (offset: number, limit: number, signal: AbortSignal) => Promise<KnowledgeFilePage>
  readonly revision: string
  readonly embeddingAuthorized: boolean
  readonly onItemsLoaded?: (items: readonly KnowledgeFileDetail[]) => void
  readonly actions: Pick<SelectedProps, 'uploadWorkspaceFile'> & {
    readonly removeWorkspaceOriginal?: SelectedProps['removeWorkspaceOriginal']
    readonly removeLibraryOriginal?: KnowledgeLibraryActions['removeLibraryOriginal']
    readonly onSettled: () => void
  } | undefined
  readonly t: Translator
}): React.JSX.Element {
  const [offset, setOffset] = useState(0)
  const [loaded, setLoaded] = useState<KnowledgeFilePage | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const [refresh, setRefresh] = useState(0)
  const onItemsLoadedRef = useRef(onItemsLoaded)
  onItemsLoadedRef.current = onItemsLoaded
  const page = loaded?.offset === offset ? loaded : null

  useEffect(() => {
    const request = new AbortController()
    void (async () => {
      try {
        const result = await loadFiles(offset, PAGE_SIZE, request.signal)
        if (!request.signal.aborted) {
          setFailed(null)
          if (result.items.length === 0 && offset > 0 && result.total > 0) {
            const prevOffset = Math.max(0, Math.floor((result.total - 1) / PAGE_SIZE) * PAGE_SIZE)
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
      }
    })()
    return () => { request.abort() }
  }, [loadFiles, offset, refresh, revision, t])

  const moveTo = (nextOffset: number): void => {
    setFailed(null)
    setLoaded(null)
    setOffset(nextOffset)
  }
  const missingVectorCount = !embeddingAuthorized || page === null
    ? 0
    : page.items.filter(item => item.status === 'indexed' && item.embeddingModelKey === undefined).length

  return (
    <section className={css.card} aria-label={t('fileDetails')}>
      <h3>{t('fileDetails')}</h3>
      {failed !== null ? (
        <div className={css.feedback}>
          <p role="alert" className={css.error}>{failed}</p>
          <div className={css.actions}>
            <Button variant="outline" size="sm" onClick={() => {
              setFailed(null)
              setRefresh(value => value + 1)
            }}>{t('retryStatus')}</Button>
            <Button variant="ghost" size="sm" onClick={() => { setFailed(null) }}>{t('dismissError')}</Button>
          </div>
        </div>
      ) : page === null && <p role="status" className={css.hint}>{t('loadingFiles')}</p>}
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
              {page.total > PAGE_SIZE && (
                <div className={css.pagination}>
                  <Button variant="outline" size="sm" disabled={offset === 0} onClick={() => { moveTo(offset - PAGE_SIZE) }}>
                    {t('previousPage')}
                  </Button>
                  <span role="status" className={css.hint}>{t('fileRange', {
                    start: offset + 1, end: Math.min(offset + PAGE_SIZE, page.total), total: page.total,
                  })}</span>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={offset + PAGE_SIZE >= page.total}
                    onClick={() => { moveTo(offset + PAGE_SIZE) }}
                  >
                    {t('nextPage')}
                  </Button>
                </div>
              )}
            </>
          )}
        </>
      )}
    </section>
  )
}

function FileDetail({ file, t, children }: {
  readonly file: KnowledgeFileDetail
  readonly t: Translator
  readonly children?: React.ReactNode
}): React.JSX.Element {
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
