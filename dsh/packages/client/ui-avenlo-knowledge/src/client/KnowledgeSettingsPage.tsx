/** Workspace knowledge management rendered inline in the system settings panel. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import type { WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {
  KnowledgeFileDetail,
  KnowledgeSearchFilter,
  KnowledgeStatus,
  KnowledgeSyncSummary,
  WorkspaceLibraryBinding,
} from '@deepseek-ai/dsh-avenlo-knowledge/types'
import { SelectMenu, pickDefined, type SelectMenuOption } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import {
  Button,
  PathLabel,
  StateDot,
  type StateDotState,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { KnowledgeIndexSearch } from './KnowledgeIndexSearch.tsx'
import { KnowledgeEmbeddingSettings } from './KnowledgeEmbeddingSettings.tsx'
import { KnowledgeLibraryManager } from './KnowledgeLibraryManager.tsx'
import { KnowledgeOcrSettings } from './KnowledgeOcrSettings.tsx'
import { KnowledgeRerankSettings } from './KnowledgeRerankSettings.tsx'
import { KnowledgeUpload } from './KnowledgeUpload.tsx'
import { FileDetails, findExistingRevisionAcrossPages } from './KnowledgeFileActions.tsx'
import { LinkedFoldersSection } from './LinkedFoldersSection.tsx'
import type { EmbeddingSettingsState } from './embedding-settings.ts'
import { RagflowSettings } from './RagflowSettings.tsx'
import css from './KnowledgeSettingsPage.module.css'
import { formatKnowledgeError, type NS } from './locales.ts'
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
type WorkspaceBindingState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'ready'; readonly workspaceId: string; readonly binding: WorkspaceLibraryBinding }
  | { readonly kind: 'failed'; readonly workspaceId: string }

interface ManualWorkspaceSelection {
  readonly forDefaultId: string
  readonly workspaceId: string
}

function indexState(status: KnowledgeStatus, syncing: boolean, error: string | null): StateDotState {
  if (syncing) return 'ongoing'
  if (error !== null || status.errorFiles.length > 0) return 'error'
  if (status.ocrRequiredFiles.length > 0 || status.skippedLargeFiles > 0
    || (status.ragflow !== undefined && status.ragflow.state !== 'ready')) return 'warning'
  return status.indexedFileCount > 0 || status.lastSyncedAt !== null ? 'done' : 'idle'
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
  const [librariesUnsupported, setLibrariesUnsupported] = useState(false)
  const [backendRevision, setBackendRevision] = useState(0)
  const [selectedLibraryId, setSelectedLibraryId] = useState<string | null>(null)
  const [bindingState, setBindingState] = useState<WorkspaceBindingState>({ kind: 'idle' })
  const [libraryRefresh, setLibraryRefresh] = useState(0)
  const [manualSelection, setManualSelection] = useState<ManualWorkspaceSelection | null>(null)
  const current = sessionId === undefined ? undefined : workspaces.find(workspace => workspace.sessionIds.some(id => id === sessionId))
  const currentWorkspaceId = current?.workspaceId ?? ''
  const manualWorkspaceId = manualSelection !== null && manualSelection.forDefaultId === currentWorkspaceId
    ? manualSelection.workspaceId
    : undefined
  const activeWorkspace = manualWorkspaceId !== undefined
    ? (manualWorkspaceId === '' ? undefined : workspaces.find(item => item.workspaceId === manualWorkspaceId) ?? current)
    : current
  const effectiveWorkspaceId = activeWorkspace?.workspaceId ?? ''
  useEffect(() => {
    setLibrariesUnsupported(false)
    setBindingState(prev => (prev.kind === 'idle' ? prev : { kind: 'idle' }))
  }, [actions.libraries, backendRevision, ragflowActive])
  useEffect(() => {
    setManualSelection(prev => (prev !== null && prev.forDefaultId !== currentWorkspaceId ? null : prev))
  }, [currentWorkspaceId])
  const bumpLibraries = useCallback(() => { setLibraryRefresh(value => value + 1) }, [])
  const markLibrariesUnsupported = useCallback(() => { setLibrariesUnsupported(true) }, [])
  const markBindingFailed = useCallback((workspaceId: string) => {
    setBindingState({ kind: 'failed', workspaceId })
  }, [])
  const handleSelectWorkspace = useCallback((nextWorkspaceId: string) => {
    setManualSelection({ forDefaultId: currentWorkspaceId, workspaceId: nextWorkspaceId })
    if (nextWorkspaceId !== effectiveWorkspaceId) {
      setBindingState(prev => (prev.kind === 'idle' ? prev : { kind: 'idle' }))
    }
  }, [currentWorkspaceId, effectiveWorkspaceId])
  const handleBackendChanged = useCallback(() => {
    setBackendRevision(value => value + 1)
    setLibrariesUnsupported(false)
    setBindingState(prev => (prev.kind === 'idle' ? prev : { kind: 'idle' }))
  }, [])
  const handleBindingUpdated = useCallback((next: WorkspaceLibraryBinding | null) => {
    if (next === null) {
      setBindingState(prev => (prev.kind === 'idle' ? prev : { kind: 'idle' }))
      return
    }
    setBindingState({ kind: 'ready', workspaceId: next.workspaceId, binding: next })
    setSelectedLibraryId((currentSelected) => {
      if (currentSelected !== null && next.libraries.some(lib => lib.id === currentSelected)) return currentSelected
      return next.defaultLibraryId ?? next.attachedLibraryIds[0] ?? next.libraries[0]?.id ?? null
    })
  }, [])
  const noopBinding = useCallback((_next: WorkspaceLibraryBinding | null) => {}, [])
  const handleReset = useCallback(() => {
    setLibrariesUnsupported(false)
    setBindingState(prev => (prev.kind === 'idle' ? prev : { kind: 'idle' }))
    bumpLibraries()
  }, [bumpLibraries])
  useEffect(() => actions.subscribeReset?.(handleReset), [actions.subscribeReset, handleReset])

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
  const libs = ragflowActive || librariesUnsupported ? undefined : actions.libraries
  const binding = bindingState.kind === 'ready' && bindingState.workspaceId === effectiveWorkspaceId
    ? bindingState.binding
    : null
  const deferShelfLoad = (workspacePhase !== 'ready' && workspaceError === null)
    || (effectiveWorkspaceId !== '' && (bindingState.kind === 'idle' || bindingState.workspaceId !== effectiveWorkspaceId))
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
        <div className={css.collection}>
          <KnowledgeLibraryManager
            section="shelf"
            libraries={libs}
            selectedLibraryId={selectedLibraryId}
            refreshToken={libraryRefresh}
            deferLoad={deferShelfLoad}
            onSelectLibrary={setSelectedLibraryId}
            onBindingUpdated={noopBinding}
            onUnsupported={markLibrariesUnsupported}
            onCatalogMutated={bumpLibraries}
            t={t}
          />
          {selectedLibraryId !== null && (
            <ScopeDetails
              key={JSON.stringify([selectedLibraryId, backendRevision])}
              scope={{
                kind: 'library',
                libraryId: selectedLibraryId,
                ...(attachedWorkspaceId === undefined ? {} : { workspaceId: attachedWorkspaceId }),
                libraries: libs,
                onLibraryMutated: bumpLibraries,
              }}
              uploadWorkspaceFile={actions.uploadWorkspaceFile}
              renderOriginal={actions.renderOriginal}
              {...pickDefined({ readCitationPreview: actions.readCitationPreview })}
              subscribeReset={actions.subscribeReset}
              embeddingMode={embeddingMode}
              authorizedWorkspaceIds={authorizedWorkspaceIds}
              t={t}
            />
          )}
          <details className={css.disclosure}>
            <summary>
              {t('workspaceScopeSectionTitle')}
              {activeWorkspace !== undefined && <span className={css.fileCount}>{activeWorkspace.title}</span>}
              {bindingState.kind === 'failed' && <StateDot state="error" size={8} />}
            </summary>
            <p className={css.callout}>{t('workspaceScopeSectionHint')}</p>
            {workspaces.length > 0 ? (
              <WorkspaceScopeSection
                selectedWorkspaceId={effectiveWorkspaceId}
                workspaces={workspaces}
                libraries={libs}
                selectedLibraryId={selectedLibraryId}
                libraryRefresh={libraryRefresh}
                onSelectLibrary={setSelectedLibraryId}
                onBindingUpdated={handleBindingUpdated}
                onBindingFailed={markBindingFailed}
                onUnsupported={markLibrariesUnsupported}
                onSelectWorkspace={handleSelectWorkspace}
                onCatalogMutated={bumpLibraries}
                t={t}
              />
            ) : (
              workspaceError === null && (
                <p role="status" className={css.callout}>{t(workspacePhase === 'ready' ? 'openWorkspaceHelp' : 'loadingWorkspaces')}</p>
              )
            )}
          </details>
        </div>
      ) : workspaces.length > 0 ? (
        <WorkspaceSelection
          selectedWorkspaceId={effectiveWorkspaceId}
          workspaces={workspaces}
          backendRevision={backendRevision}
          embeddingMode={embeddingMode}
          authorizedWorkspaceIds={authorizedWorkspaceIds}
          onSelectWorkspace={handleSelectWorkspace}
          {...actions}
        />
      ) : (
        workspaceError === null && (
          <p role="status" className={css.callout}>{t(workspacePhase === 'ready' ? 'openWorkspaceHelp' : 'loadingWorkspaces')}</p>
        )
      )}
      <EngineSettingsSection
        ragflow={actions.ragflow}
        {...(activeWorkspace === undefined ? {} : { workspace: activeWorkspace })}
        embedding={embedding}
        useEmbeddingSettings={useEmbeddingSettings}
        {...(discoverLocalEmbeddings === undefined ? {} : { discoverLocalEmbeddings })}
        {...(testEmbeddingConnection === undefined ? {} : { testEmbeddingConnection })}
        {...rerankProps}
        {...ocrProps}
        onRagflowActiveChange={setRagflowActive}
        onBackendChanged={handleBackendChanged}
        t={t}
      />
    </section>
  )
}

function EngineSettingsSection({
  ragflow,
  workspace,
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
  onBackendChanged,
  t,
}: EmbeddingProps & RerankProps & OcrProps & {
  readonly ragflow?: SelectedProps['ragflow']
  readonly workspace?: WorkspaceView
  readonly onRagflowActiveChange: (active: boolean) => void
  readonly onBackendChanged: () => void
  readonly t: Translator
}): React.JSX.Element {
  return (
    <details className={css.disclosure}>
      <summary>{t('engineSectionHeading')}</summary>
      <RagflowSettings
        controls={ragflow}
        {...(workspace === undefined ? {} : { workspaceId: workspace.workspaceId })}
        t={t}
        onActiveChange={onRagflowActiveChange}
        onChanged={onBackendChanged}
      >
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
    </details>
  )
}

function WorkspacePickerCard({
  workspace,
  workspaces,
  onSelectWorkspace,
  t,
}: {
  readonly workspace: WorkspaceView | undefined
  readonly workspaces: readonly WorkspaceView[]
  readonly onSelectWorkspace: (workspaceId: string) => void
  readonly t: Translator
}): React.JSX.Element {
  const workspaceOptions: readonly SelectMenuOption[] = [
    { value: '', label: t('registeredWorkspaces') },
    ...workspaces.map(item => ({ value: item.workspaceId, label: item.title })),
  ]
  return (
    <section className={css.card} aria-label={t('registeredWorkspaces')}>
      <SelectMenu
        id="knowledge-workspace-select"
        label={t('selectWorkspace')}
        value={workspace?.workspaceId ?? ''}
        options={workspaceOptions}
        onChange={onSelectWorkspace}
      />
      {workspace === undefined ? (
        <ul className={css.workspaceList}>
          {workspaces.map(item => (
            <li key={item.workspaceId}>
              <button type="button" className={css.workspaceButton} onClick={() => { onSelectWorkspace(item.workspaceId) }}>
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
  )
}

function WorkspaceScopeSection({
  selectedWorkspaceId,
  workspaces,
  libraries,
  selectedLibraryId,
  libraryRefresh,
  onSelectLibrary,
  onBindingUpdated,
  onBindingFailed,
  onUnsupported,
  onSelectWorkspace,
  onCatalogMutated,
  t,
}: {
  readonly selectedWorkspaceId: string
  readonly workspaces: readonly WorkspaceView[]
  readonly libraries: KnowledgeLibraryActions
  readonly selectedLibraryId: string | null
  readonly libraryRefresh: number
  readonly onSelectLibrary: (libraryId: string | null) => void
  readonly onBindingUpdated: (binding: WorkspaceLibraryBinding | null) => void
  readonly onBindingFailed: (workspaceId: string) => void
  readonly onUnsupported: () => void
  readonly onSelectWorkspace: (workspaceId: string) => void
  readonly onCatalogMutated?: () => void
  readonly t: Translator
}): React.JSX.Element {
  const workspace = workspaces.find(item => item.workspaceId === selectedWorkspaceId)
  return (
    <>
      <WorkspacePickerCard
        workspace={workspace}
        workspaces={workspaces}
        onSelectWorkspace={onSelectWorkspace}
        t={t}
      />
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
          onBindingFailed={onBindingFailed}
          onUnsupported={onUnsupported}
          {...pickDefined({ onCatalogMutated })}
          t={t}
        />
      )}
    </>
  )
}

function WorkspaceSelection({
  selectedWorkspaceId,
  workspaces,
  backendRevision,
  embeddingMode,
  authorizedWorkspaceIds,
  onSelectWorkspace,
  ...actions
}: SelectedProps & {
  readonly selectedWorkspaceId: string
  readonly workspaces: readonly WorkspaceView[]
  readonly backendRevision: number
  readonly embeddingMode: EmbeddingSettingsState['mode']
  readonly authorizedWorkspaceIds: readonly string[]
  readonly onSelectWorkspace: (workspaceId: string) => void
}): React.JSX.Element {
  const workspace = workspaces.find(item => item.workspaceId === selectedWorkspaceId)
  const { t } = actions
  return (
    <>
      <WorkspacePickerCard
        workspace={workspace}
        workspaces={workspaces}
        onSelectWorkspace={onSelectWorkspace}
        t={t}
      />
      {workspace !== undefined && (
        <ScopeDetails
          key={JSON.stringify([workspace.workspaceId, workspace.path, backendRevision])}
          scope={{
            kind: 'workspace',
            workspaceId: workspace.workspaceId,
            workspaceStatus: actions.workspaceStatus,
            watchWorkspaceStatus: actions.watchWorkspaceStatus,
            syncWorkspace: actions.syncWorkspace,
            workspaceFiles: actions.workspaceFiles,
            searchWorkspaceIndex: actions.searchWorkspaceIndex,
            removeWorkspaceOriginal: actions.removeWorkspaceOriginal,
          }}
          uploadWorkspaceFile={actions.uploadWorkspaceFile}
          renderOriginal={actions.renderOriginal}
          {...pickDefined({ readCitationPreview: actions.readCitationPreview })}
          subscribeReset={actions.subscribeReset}
          embeddingMode={embeddingMode}
          authorizedWorkspaceIds={authorizedWorkspaceIds}
          t={t}
        />
      )}
    </>
  )
}



type ScopeDetailsTarget =
  | {
    readonly kind: 'library'
    readonly libraryId: string
    readonly workspaceId?: WorkspaceView['workspaceId']
    readonly libraries: KnowledgeLibraryActions
    readonly onLibraryMutated: () => void
  }
  | {
    readonly kind: 'workspace'
    readonly workspaceId: WorkspaceView['workspaceId']
    readonly workspaceStatus: SelectedProps['workspaceStatus']
    readonly watchWorkspaceStatus?: SelectedProps['watchWorkspaceStatus']
    readonly syncWorkspace: SelectedProps['syncWorkspace']
    readonly workspaceFiles: SelectedProps['workspaceFiles']
    readonly searchWorkspaceIndex: SelectedProps['searchWorkspaceIndex']
    readonly removeWorkspaceOriginal: SelectedProps['removeWorkspaceOriginal']
  }

function ScopeDetails({
  scope,
  uploadWorkspaceFile,
  renderOriginal,
  readCitationPreview,
  subscribeReset,
  embeddingMode,
  authorizedWorkspaceIds,
  t,
}: {
  readonly scope: ScopeDetailsTarget
  readonly uploadWorkspaceFile: SelectedProps['uploadWorkspaceFile']
  readonly renderOriginal: SelectedProps['renderOriginal']
  readonly readCitationPreview?: SelectedProps['readCitationPreview']
  readonly subscribeReset: SelectedProps['subscribeReset']
  readonly embeddingMode: EmbeddingSettingsState['mode']
  readonly authorizedWorkspaceIds: readonly string[]
  readonly t: Translator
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
  const onLibraryMutated = scope.kind === 'library' ? scope.onLibraryMutated : undefined
  const refreshAfterUpload = useCallback(() => {
    setFileRefresh(value => value + 1)
    retry()
    onLibraryMutated?.()
  }, [onLibraryMutated, retry])

  const isLibrary = scope.kind === 'library'
  const libraryId = isLibrary ? scope.libraryId : undefined
  const scopeWorkspaceId = scope.workspaceId
  const libraries = isLibrary ? scope.libraries : undefined
  const workspaceStatus = isLibrary ? undefined : scope.workspaceStatus
  const watchWorkspaceStatus = isLibrary ? undefined : scope.watchWorkspaceStatus
  const syncWorkspace = isLibrary ? undefined : scope.syncWorkspace

  useEffect(() => {
    const request = new AbortController()
    const { signal } = request
    void (async () => {
      try {
        if (libraries !== undefined && libraryId !== undefined) {
          const value = await libraries.libraryStatus(libraryId, signal)
          if (!signal.aborted) {
            setStatus(value)
            setStatusLoaded(true)
            setStatusError(null)
          }
          return
        }
        if (scopeWorkspaceId === undefined) return
        if (watchWorkspaceStatus === undefined) {
          if (workspaceStatus === undefined) return
          const value = await workspaceStatus(scopeWorkspaceId, signal)
          if (!signal.aborted) {
            setStatus(value)
            setStatusLoaded(true)
            setStatusError(null)
          }
          return
        }
        for await (const value of watchWorkspaceStatus(scopeWorkspaceId, signal)) {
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
  }, [libraries, libraryId, refresh, scopeWorkspaceId, t, watchWorkspaceStatus, workspaceStatus])
  useEffect(() => subscribeReset?.(retry), [retry, subscribeReset])
  useEffect(() => () => {
    syncRequest.current?.abort()
    syncRequest.current = undefined
  }, [])

  const sync = useCallback(async (): Promise<void> => {
    if (syncRequest.current !== undefined) return
    const request = new AbortController()
    syncRequest.current = request
    setSyncing(true)
    setSummary(null)
    setSyncError(null)
    try {
      let result: KnowledgeSyncSummary
      if (libraries !== undefined && libraryId !== undefined) {
        result = await libraries.syncLibrary(libraryId, scopeWorkspaceId, request.signal)
      } else if (syncWorkspace !== undefined && scopeWorkspaceId !== undefined) {
        result = await syncWorkspace(scopeWorkspaceId, undefined, request.signal)
      } else {
        throw new Error('Missing knowledge sync handler')
      }
      if (!request.signal.aborted) {
        setSummary(result)
        if (isLibrary) {
          refreshAfterUpload()
        } else {
          setFileRefresh(value => value + 1)
          if (watchWorkspaceStatus === undefined || statusError !== null) retry()
        }
      }
    } catch (error) {
      if (!request.signal.aborted) setSyncError(formatKnowledgeError(error, t))
    } finally {
      if (syncRequest.current === request) {
        syncRequest.current = undefined
        setSyncing(false)
      }
    }
  }, [isLibrary, libraries, libraryId, refreshAfterUpload, retry, scopeWorkspaceId, statusError, syncWorkspace, t, watchWorkspaceStatus])
  const handleSyncClick = useCallback(() => { void sync() }, [sync])
  const handleLinkedFolderMutated = useCallback(() => {
    refreshAfterUpload()
    onLibraryMutated?.()
  }, [onLibraryMutated, refreshAfterUpload])
  const dismissStatusError = useCallback(() => { setStatusError(null) }, [])
  const dismissSyncError = useCallback(() => { setSyncError(null) }, [])

  const workspaceFiles = isLibrary ? undefined : scope.workspaceFiles
  const loadFiles = useCallback(
    (offset: number, limit: number, signal: AbortSignal) => {
      if (libraries !== undefined && libraryId !== undefined) {
        return libraries.libraryFiles(libraryId, offset, limit, signal)
      }
      if (workspaceFiles !== undefined && scopeWorkspaceId !== undefined) {
        return workspaceFiles(scopeWorkspaceId, offset, limit, signal)
      }
      return Promise.reject(new Error('Missing knowledge file loader'))
    },
    [libraries, libraryId, scopeWorkspaceId, workspaceFiles],
  )
  const searchLib = useCallback(
    (_id: string, query: string, signal: AbortSignal, filter?: KnowledgeSearchFilter) => {
      if (libraries === undefined || libraryId === undefined) {
        return Promise.reject(new Error('Missing knowledge library search handler'))
      }
      return libraries.searchLibrary(libraryId, query, signal, filter, scopeWorkspaceId)
    },
    [libraries, libraryId, scopeWorkspaceId],
  )
  const resolveExistingFile = useCallback(
    (fileName: string, signal: AbortSignal) => findExistingRevisionAcrossPages(loadedItems, loadFiles, fileName, signal),
    [loadFiles, loadedItems],
  )

  const remote = isLibrary ? undefined : status?.ragflow
  const raglite = !isLibrary && status?.raglite === true
  const accessible = status !== null && (isLibrary ? statusError === null : remote === undefined || remote.state === 'ready')
  const syncNotice = summary === null
    ? null
    : !isLibrary && summary.ragflow !== undefined
      ? t('ragflowRefreshed')
      : t('syncDoneNotice', {
        added: summary.added.length,
        updated: summary.updated.length,
        removed: summary.removed.length,
      })
  const showSearch = accessible && (isLibrary || remote?.state === 'ready' || status.lastSyncedAt !== null)
  const showUpload = isLibrary || accessible || (statusLoaded && status === null && statusError === null)
  const allowRenderOriginal = isLibrary ? renderOriginal !== undefined : raglite && statusError === null && renderOriginal !== undefined
  const lastSyncedLine = status === null
    ? null
    : status.lastSyncedAt === null
      ? t('neverSynced')
      : t('lastSyncedLabel', { time: formatSyncTime(status.lastSyncedAt) })
  const embeddingAuthorized = embeddingMode === 'local'
    || (embeddingMode === 'bailian' && scope.workspaceId !== undefined && authorizedWorkspaceIds.includes(scope.workspaceId))
  const fileRevision = isLibrary || status === null
    ? `${status?.lastSyncedAt ?? ''}:${fileRefresh}`
    : `${status.lastSyncedAt ?? ''}:${remote?.documentCount ?? ''}:${remote?.fileRevision ?? ''}:`
      + `${remote?.parsedDocumentCount ?? ''}:${fileRefresh}`

  return (
    <>
      {showUpload && (
        <KnowledgeUpload
          workspaceId={scope.workspaceId ?? ''}
          {...(isLibrary ? { libraryId: scope.libraryId } : {})}
          uploadWorkspaceFile={uploadWorkspaceFile}
          resolveExistingFile={resolveExistingFile}
          onSettled={refreshAfterUpload}
          t={t}
        />
      )}
      {isLibrary && scope.libraries.linkLibraryFolder !== undefined && scope.libraries.unlinkLibraryFolder !== undefined && (
        <LinkedFoldersSection
          libraryId={scope.libraryId}
          {...pickDefined({ listLinkedFolders: scope.libraries.listLinkedFolders })}
          linkLibraryFolder={scope.libraries.linkLibraryFolder}
          unlinkLibraryFolder={scope.libraries.unlinkLibraryFolder}
          onResync={sync}
          resyncing={syncing}
          onMutated={handleLinkedFolderMutated}
          t={t}
        />
      )}
      <section className={css.card} aria-label={t('indexOverview')}>
        <div className={css.cardHeader}>
          <h3>{t('indexOverview')}</h3>
          {status !== null && (
            <div className={css.overviewSummary} role="status">
              <StateDot state={indexState(status, syncing, statusError)} size={8} />
              {isLibrary ? (
                <>
                  {status.indexedFileCount > 0 && (
                    <p className={css.overviewPrimary}>
                      {t('indexedSummary', { files: status.indexedFileCount, chunks: status.totalChunks })}
                    </p>
                  )}
                  <p className={css.hint}>{lastSyncedLine}</p>
                </>
              ) : remote === undefined ? (
                <>
                  <p className={css.hint}>{t('indexedSummary', { files: status.indexedFileCount, chunks: status.totalChunks })}</p>
                  <p className={css.hint}>{lastSyncedLine}</p>
                </>
              ) : remote.state === 'ready' ? (
                <>
                  <p className={css.hint}>
                    {t('ragflowCounts', {
                      files: remote.documentCount ?? 0,
                      parsed: remote.parsedDocumentCount ?? 0,
                      chunks: status.totalChunks,
                    })}
                  </p>
                  {remote.embeddingModel && <p className={css.hint}>{t('ragflowModel', { model: remote.embeddingModel })}</p>}
                  {remote.embeddingProvider === 'other' && <p className={css.hint}>{t('ragflowOtherModel')}</p>}
                </>
              ) : (
                <p role="status" className={css.hint}>
                  {t(
                    remote.state === 'unconfigured'
                      ? 'ragflowUnconfigured'
                      : remote.state === 'unbound'
                        ? 'ragflowUnbound'
                        : 'ragflowUnavailable',
                  )}
                </p>
              )}
              {status.ocrRequiredFiles.length > 0 && (
                <p className={css.hint}>{t('ocrSectionTitle', { count: status.ocrRequiredFiles.length })}</p>
              )}
              {status.errorFiles.length > 0 && <p className={css.hint}>{t('indexErrors', { count: status.errorFiles.length })}</p>}
              {status.skippedLargeFiles > 0 && (
                <p className={css.hint}>{t('skippedLargeLabel', { count: status.skippedLargeFiles })}</p>
              )}
            </div>
          )}
          <Button variant="outline" size="sm" disabled={syncing || !accessible} onClick={handleSyncClick}>
            {t(syncing ? 'syncingButton' : 'syncButton')}
          </Button>
        </div>
        {showSearch && (
          <details className={css.searchSection}>
            <summary>{t('searchIndex')}</summary>
            <KnowledgeIndexSearch
              targetId={isLibrary ? scope.libraryId : scope.workspaceId}
              citationWorkspaceId={scope.workspaceId ?? ''}
              {...(isLibrary ? { targetLibraryId: scope.libraryId } : {})}
              search={isLibrary ? searchLib : scope.searchWorkspaceIndex}
              t={t}
              inline
              compactFilters
              onResyncCitation={sync}
              {...pickDefined({
                refreshToken: isLibrary || raglite ? fileRefresh : undefined,
                hidePathPrefix: isLibrary ? undefined : remote !== undefined,
                renderOriginal: allowRenderOriginal ? renderOriginal : undefined,
                readCitationPreview,
              })}
            />
          </details>
        )}
        {status === null && statusError === null && <p role="status" className={css.hint}>{t('loadingIndex')}</p>}
        {statusError !== null && (
          <div className={css.feedback}>
            <p role="alert" className={css.error}>{statusError === '' ? t('statusUnavailable') : statusError}</p>
            <div className={css.actions}>
              <Button variant="outline" size="sm" onClick={retry}>{t('retryStatus')}</Button>
              <Button variant="ghost" size="sm" onClick={dismissStatusError}>{t('dismissError')}</Button>
            </div>
          </div>
        )}
        {syncNotice !== null && <p role="status" className={css.hint}>{syncNotice}</p>}
        {summary?.bailianEmbeddingFailed === true && <p role="alert" className={css.error}>{t('embeddingBailianFailed')}</p>}
        {syncError !== null && (
          <div className={css.feedback}>
            <p role="alert" className={css.error}>{syncError}</p>
            <Button variant="ghost" size="sm" onClick={dismissSyncError}>{t('dismissError')}</Button>
          </div>
        )}
      </section>
      {accessible && (
        <FileDetails
          revision={fileRevision}
          workspaceId={scope.workspaceId ?? ''}
          {...(isLibrary ? { libraryId: scope.libraryId } : {})}
          loadFiles={loadFiles}
          embeddingAuthorized={embeddingAuthorized}
          onItemsLoaded={setLoadedItems}
          t={t}
          actions={isLibrary
            ? { uploadWorkspaceFile, removeLibraryOriginal: scope.libraries.removeLibraryOriginal, onSettled: refreshAfterUpload }
            : raglite && statusError === null
              ? { uploadWorkspaceFile, removeWorkspaceOriginal: scope.removeWorkspaceOriginal, onSettled: refreshAfterUpload }
              : undefined}
        />
      )}
    </>
  )
}
