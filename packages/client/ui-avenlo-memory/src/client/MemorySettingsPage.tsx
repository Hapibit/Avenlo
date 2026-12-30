/** System settings section for Avenlo long-term memory retrieval and 3-scope Bailian privacy controls. */
import { useCallback, useEffect, useRef, useState, type JSX } from 'react'
import {
  Button,
  Checkbox,
  SegmentedControl,
  SettingsForm,
  SettingsValueField,
  type SegmentedControlOption,
  type SettingsFieldState,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { SelectMenu, useAbortableResource, type SelectMenuOption } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { isBailianScopeAuthorized, memoryBailianModels, type MemoryBailianRegion, type MemoryEmbeddingMode, type MemoryRecallStrategy } from './embedding-settings.ts'
import type { MemoryKey, NS } from './locales.ts'
import type { MemorySettingsInjected } from './types.ts'
import { formatFriendlyMemoryError } from './ui-helpers.ts'
import css from './MemorySettingsPage.module.css'

/** Runtime workspace list, localized copy, and staged memory embedding form bindings. */
export type MemorySettingsPageProps = Pick<PropsRuntime<'settings.section'>, 'useWorkspaces'>
  & PropsLocale<typeof NS>
  & InjectFace<MemorySettingsInjected>

type PrimaryRetrievalMode = 'lexical' | 'api'
type ApiEmbeddingProvider = Exclude<MemoryEmbeddingMode, 'lexical' | 'builtin-local'>

function isApiEmbeddingProvider(mode: MemoryEmbeddingMode): mode is ApiEmbeddingProvider {
  return mode !== 'lexical' && mode !== 'builtin-local'
}

const MEMORY_SETTINGS_PENDING_TIMEOUT_MS = 10_000

/**
 * Collapse long directory prefixes into an ellipsis-prefixed tail (e.g. `…/avenlo/memory`)
 * while preserving the full path for tooltips and clipboard copy actions.
 */
export function formatCompactMemoryPath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (trimmed.length === 0) return ''
  const segments = trimmed.split(/[\\/]+/u).filter(Boolean)
  if (segments.length <= 2) return trimmed
  return `…/${segments.slice(-2).join('/')}`
}

const MODE_DESC_KEYS: Readonly<Record<MemoryEmbeddingMode, MemoryKey>> = {
  lexical: 'memoryModeLexicalDesc',
  'builtin-local': 'memoryModeLocalDesc',
  local: 'memoryModeLocalDesc',
  bailian: 'memoryModeBailianDesc',
  remote: 'memoryModeRemoteDesc',
}

const RECALL_STRATEGY_DESC_KEYS: Readonly<Record<MemoryRecallStrategy, MemoryKey>> = {
  'model-first': 'memoryRecallModelFirstDesc',
  'embedding-only': 'memoryRecallEmbeddingOnlyDesc',
  lexical: 'memoryRecallLexicalOnlyDesc',
}

const STORAGE_FILE_CATEGORIES: readonly { titleKey: MemoryKey; noteKey: MemoryKey; descKey: MemoryKey }[] = [
  { titleKey: 'memoryStorageCatCoreTitle', noteKey: 'memoryStorageCatCoreNote', descKey: 'memoryStorageCatCoreDesc' },
  { titleKey: 'memoryStorageCatCacheTitle', noteKey: 'memoryStorageCatCacheNote', descKey: 'memoryStorageCatCacheDesc' },
  { titleKey: 'memoryStorageCatCompanionTitle', noteKey: 'memoryStorageCatCompanionNote', descKey: 'memoryStorageCatCompanionDesc' },
]

type EmbeddingTextFieldKey =
  | 'remoteEndpoint'
  | 'remoteModel'
  | 'remoteApiKeyEnv'
  | 'remoteDimensions'
  | 'endpoint'
  | 'model'
  | 'dimensions'

type ScopeToggleFieldKey = 'remoteAuthorizeGlobal' | 'authorizeGlobal' | 'remoteAuthorizeSession' | 'authorizeSession'

function EmbeddingValueField({
  id,
  field,
  label,
  hint,
  placeholder,
  overriddenLabel,
  resetLabel,
  invalidLabel,
  disabled,
  valueState,
  onEditField,
  onResetField,
}: {
  readonly id: string
  readonly field: EmbeddingTextFieldKey
  readonly label: string
  readonly hint?: string | undefined
  readonly placeholder?: string | undefined
  readonly overriddenLabel: string
  readonly resetLabel: string
  readonly invalidLabel: string
  readonly disabled: boolean
  readonly valueState: SettingsFieldState
  readonly onEditField: (field: EmbeddingTextFieldKey, text: string) => void
  readonly onResetField: (field: EmbeddingTextFieldKey) => void
}): JSX.Element {
  const handleEdit = useCallback((text: string) => { onEditField(field, text) }, [field, onEditField])
  const handleReset = useCallback(() => { onResetField(field) }, [field, onResetField])
  return (
    <SettingsValueField
      id={id}
      label={label}
      {...(hint !== undefined ? { hint } : {})}
      {...(placeholder !== undefined ? { placeholder } : {})}
      overriddenLabel={overriddenLabel}
      resetLabel={resetLabel}
      invalidLabel={invalidLabel}
      disabled={disabled}
      {...valueState}
      onEdit={handleEdit}
      onReset={handleReset}
    />
  )
}

function ScopeToggleCheckbox({
  field,
  checked,
  disabled,
  label,
  onToggle,
}: {
  readonly field: ScopeToggleFieldKey
  readonly checked: boolean
  readonly disabled: boolean
  readonly label: string
  readonly onToggle: (field: ScopeToggleFieldKey, next: boolean) => void
}): JSX.Element {
  const handleChange = useCallback((next: boolean) => { onToggle(field, next) }, [field, onToggle])
  return (
    <Checkbox
      className={css.scopeCheckbox}
      checked={checked}
      disabled={disabled}
      label={label}
      onChange={handleChange}
    />
  )
}

function WorkspaceScopeCheckbox({
  workspaceId,
  checked,
  disabled,
  label,
  onToggle,
}: {
  readonly workspaceId: string
  readonly checked: boolean
  readonly disabled: boolean
  readonly label: string
  readonly onToggle: (workspaceId: string, checked: boolean) => void
}): JSX.Element {
  const handleChange = useCallback((next: boolean) => { onToggle(workspaceId, next) }, [onToggle, workspaceId])
  return (
    <Checkbox
      className={css.scopeCheckbox}
      checked={checked}
      disabled={disabled}
      label={label}
      onChange={handleChange}
    />
  )
}

/**
 * Render the system settings panel for Avenlo memory retrieval modes and per-scope cloud consent.
 * @param props - Workspace hook, locale translator, and staged `avenlo-memory` settings bindings.
 * @returns Accessible settings section for lexical, local loopback, and Bailian hybrid memory recall.
 */
export function MemorySettingsPage({
  useWorkspaces,
  embedding,
  useEmbeddingSettings,
  retryConfig,
  readStorageDir,
  warmVectors,
  t,
}: MemorySettingsPageProps): JSX.Element {
  const state = useEmbeddingSettings(snapshot => snapshot)
  const workspaces = useWorkspaces(snapshot => snapshot.items)
  const disabled = !state.writable || state.saving
  const workspaceIdsRef = useRef<readonly string[]>(state.workspaceIds)
  workspaceIdsRef.current = state.workspaceIds
  const remoteWorkspaceIdsRef = useRef<readonly string[]>(state.remoteWorkspaceIds)
  remoteWorkspaceIdsRef.current = state.remoteWorkspaceIds
  const [copiedPath, setCopiedPath] = useState(false)
  const [warmStatusText, setWarmStatusText] = useState<string | null>(null)
  const lastApiProviderRef = useRef<ApiEmbeddingProvider>(
    isApiEmbeddingProvider(state.mode)
      ? state.mode
      : isApiEmbeddingProvider(state.savedMode)
        ? state.savedMode
        : state.remoteEndpoint.text.trim() !== ''
          ? 'remote'
          : state.endpoint.text.trim() !== ''
            ? 'local'
            : 'bailian',
  )
  if (isApiEmbeddingProvider(state.mode)) {
    lastApiProviderRef.current = state.mode
  }
  const copyTimerRef = useRef<number | undefined>(undefined)
  const [formPendingTimedOut, setFormPendingTimedOut] = useState(false)
  const [storagePendingTimedOut, setStoragePendingTimedOut] = useState(false)

  const {
    data: rawStorageDir,
    loading: storageLoading,
    error: storageError,
    refresh: refreshStorageDir,
  } = useAbortableResource(
    async (signal) => {
      if (readStorageDir === undefined) return undefined
      try {
        return await readStorageDir(signal)
      } catch (error: unknown) {
        if (typeof error === 'object' && error !== null && Reflect.get(error, 'name') === 'AbortError') {
          const aborted = new Error(t('memoryStorageReadAborted'))
          aborted.name = 'AbortError'
          throw aborted
        }
        throw error
      }
    },
    [readStorageDir],
    {
      enabled: readStorageDir !== undefined,
      resetOnDisable: true,
      onError: (error) => {
        console.debug('[avenlo-memory] storage directory unavailable:', error.message)
      },
    },
  )
  const storageDir = typeof rawStorageDir === 'string' && rawStorageDir.trim() !== '' ? rawStorageDir : undefined

  const { loading: warmingVectors, refresh: refreshWarmVectors } = useAbortableResource(
    signal => (warmVectors === undefined ? Promise.resolve({ warmed: 0, skipped: true }) : warmVectors(signal)),
    [warmVectors],
    {
      enabled: warmVectors !== undefined,
      immediate: false,
      onSuccess: (res) => {
        setWarmStatusText(res.warmed > 0 ? t('memoryWarmVectorsDone', { count: res.warmed }) : t('memoryWarmVectorsUpToDate'))
      },
      onError: () => {
        setWarmStatusText(t('memoryWarmVectorsFailed'))
      },
    },
  )

  const formLoading = !state.available && state.formStatus === 'loading'
  useEffect(() => {
    if (!formLoading) {
      setFormPendingTimedOut(false)
      return
    }
    const timer = window.setTimeout(() => { setFormPendingTimedOut(true) }, MEMORY_SETTINGS_PENDING_TIMEOUT_MS)
    return () => { window.clearTimeout(timer) }
  }, [formLoading])

  useEffect(() => {
    if (!storageLoading || storageDir !== undefined) {
      setStoragePendingTimedOut(false)
      return
    }
    const timer = window.setTimeout(() => { setStoragePendingTimedOut(true) }, MEMORY_SETTINGS_PENDING_TIMEOUT_MS)
    return () => { window.clearTimeout(timer) }
  }, [storageLoading, storageDir])

  useEffect(() => () => {
    if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current)
  }, [])

  const runWarmVectors = useCallback((): void => {
    if (warmVectors === undefined || warmingVectors) return
    setWarmStatusText(null)
    refreshWarmVectors()
  }, [warmVectors, warmingVectors, refreshWarmVectors])

  const handleRetryUnavailable = useCallback((): void => {
    setFormPendingTimedOut(false)
    setStoragePendingTimedOut(false)
    if (readStorageDir !== undefined) refreshStorageDir()
    if (retryConfig !== undefined) {
      void Promise.resolve(retryConfig()).catch((error: unknown) => {
        console.debug('[avenlo-memory] settings config retry failed:', error instanceof Error ? error.message : String(error))
      })
    }
  }, [readStorageDir, refreshStorageDir, retryConfig])

  const storageErrorText = storageError === null
    ? null
    : storageError.name === 'AbortError'
      ? t('memoryStorageReadAborted')
      : formatFriendlyMemoryError(storageError, t('memoryStorageReadFailed'))

  const copyStoragePath = useCallback((): void => {
    if (storageDir === undefined || storageDir.trim().length === 0) return
    const clipboard = typeof navigator === 'undefined' ? undefined : Reflect.get(navigator, 'clipboard') as Clipboard | undefined
    if (clipboard === undefined || typeof clipboard.writeText !== 'function') return
    void clipboard.writeText(storageDir).then(() => {
      setCopiedPath(true)
      if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => { setCopiedPath(false) }, 1800)
    }).catch((error: unknown) => {
      console.debug('[avenlo-memory] clipboard copy failed:', error instanceof Error ? error.message : String(error))
    })
  }, [storageDir])

  const registeredWorkspaceIds = new Set<string>(workspaces.map(ws => ws.workspaceId))
  const activeWorkspaceIds = state.workspaceIds.filter(id => registeredWorkspaceIds.has(id))
  const activeRemoteWorkspaceIds = state.remoteWorkspaceIds.filter(id => registeredWorkspaceIds.has(id))
  const savedBailianAuthorized = isBailianScopeAuthorized(
    {
      authorizeGlobal: state.savedAuthorizeGlobal,
      authorizeSession: state.savedAuthorizeSession,
      workspaceIds: state.savedWorkspaceIds,
    },
    registeredWorkspaceIds,
  )
  const savedRemoteAuthorized = isBailianScopeAuthorized(
    {
      authorizeGlobal: state.savedRemoteAuthorizeGlobal,
      authorizeSession: state.savedRemoteAuthorizeSession,
      workspaceIds: state.savedRemoteWorkspaceIds,
    },
    registeredWorkspaceIds,
  )

  const statusKey: MemoryKey = state.savedMode === 'bailian'
    ? (savedBailianAuthorized ? 'memoryStatusBailianActive' : 'memoryStatusBailianNoScope')
    : state.savedMode === 'remote'
      ? (savedRemoteAuthorized && state.configured ? 'memoryStatusRemoteActive' : 'memoryStatusRemoteNoScope')
      : state.savedMode === 'local' && state.configured
        ? 'memoryStatusLocal'
        : 'memoryStatusLexical'

  const statusWarning = state.dirty || (
    state.savedMode === 'bailian'
      ? !savedBailianAuthorized
      : state.savedMode === 'remote'
        ? !(savedRemoteAuthorized && state.configured)
        : false
  )

  const updateWorkspaceSelection = useCallback((updater: (previous: readonly string[]) => readonly string[]): void => {
    const next = updater(workspaceIdsRef.current)
    workspaceIdsRef.current = next
    embedding.edit('workspaceIds', JSON.stringify(next))
  }, [embedding])
  const updateRemoteWorkspaceSelection = useCallback((updater: (previous: readonly string[]) => readonly string[]): void => {
    const next = updater(remoteWorkspaceIdsRef.current)
    remoteWorkspaceIdsRef.current = next
    embedding.edit('remoteWorkspaceIds', JSON.stringify(next))
  }, [embedding])
  const handleApiProviderChange = useCallback((next: ApiEmbeddingProvider) => {
    lastApiProviderRef.current = next
    embedding.edit('mode', next)
  }, [embedding])
  const handlePrimaryModeChange = useCallback((next: PrimaryRetrievalMode) => {
    if (next === 'lexical') {
      embedding.edit('mode', 'lexical')
    } else {
      embedding.edit('mode', lastApiProviderRef.current)
    }
  }, [embedding])
  const handleRegionChange = useCallback((next: MemoryBailianRegion) => {
    embedding.edit('region', next)
  }, [embedding])
  const handleBailianModelChange = useCallback((next: string) => {
    embedding.edit('bailianModel', next)
  }, [embedding])
  const handleRecallStrategyChange = useCallback((next: MemoryRecallStrategy) => {
    embedding.edit('recallStrategy', next)
  }, [embedding])
  const handleEditTextField = useCallback((field: EmbeddingTextFieldKey, text: string) => {
    embedding.edit(field, text)
  }, [embedding])
  const handleResetTextField = useCallback((field: EmbeddingTextFieldKey) => {
    embedding.resetField(field)
  }, [embedding])
  const handleScopeToggle = useCallback((field: ScopeToggleFieldKey, next: boolean) => {
    embedding.edit(field, String(next))
  }, [embedding])

  const primaryMode: PrimaryRetrievalMode = isApiEmbeddingProvider(state.mode) ? 'api' : 'lexical'
  const activeApiProvider: ApiEmbeddingProvider = isApiEmbeddingProvider(state.mode) ? state.mode : lastApiProviderRef.current
  const isOfflineMode = state.mode === 'lexical' || state.mode === 'builtin-local' || state.mode === 'local'
  const recallStrategyDescKey: MemoryKey = state.recallStrategy === 'model-first' && isOfflineMode
    ? 'memoryRecallModelFirstOfflineDesc'
    : RECALL_STRATEGY_DESC_KEYS[state.recallStrategy]

  const modeOptions: readonly SegmentedControlOption<PrimaryRetrievalMode>[] = [
    { value: 'lexical', label: t('memoryModeLexicalChoice') },
    { value: 'api', label: t('memoryModeApiChoice') },
  ]
  const apiProviderOptions: readonly SelectMenuOption<ApiEmbeddingProvider>[] = [
    { value: 'bailian', label: t('memoryModeBailianChoice') },
    { value: 'remote', label: t('memoryModeRemoteChoice') },
    { value: 'local', label: t('memoryModeLocalChoice') },
  ]
  const strategyOptions: readonly SegmentedControlOption<MemoryRecallStrategy>[] = [
    { value: 'model-first', label: t('memoryRecallModelFirst') },
    { value: 'embedding-only', label: t('memoryRecallEmbeddingOnly') },
    { value: 'lexical', label: t('memoryRecallLexicalOnly') },
  ]

  const regionOptions: readonly SelectMenuOption<MemoryBailianRegion>[] = [
    { value: 'beijing', label: t('memoryRegionBeijing') },
    { value: 'singapore', label: t('memoryRegionSingapore') },
  ]

  const modelOptions: readonly SelectMenuOption[] = memoryBailianModels.map(model => ({
    value: model,
    label: model,
  }))

  const remote = state.showRemote
  const selectedIds = remote ? state.remoteWorkspaceIds : state.workspaceIds
  const updateSelection = remote ? updateRemoteWorkspaceSelection : updateWorkspaceSelection
  const handleWorkspaceScopeToggle = useCallback((workspaceId: string, checked: boolean) => {
    updateSelection(previous => (checked
      ? (previous.includes(workspaceId) ? previous : [...previous, workspaceId])
      : previous.filter(id => id !== workspaceId)))
  }, [updateSelection])
  const globalChecked = remote ? state.remoteAuthorizeGlobal : state.authorizeGlobal
  const sessionChecked = remote ? state.remoteAuthorizeSession : state.authorizeSession
  const selectedScopeCount = Number(globalChecked) + Number(sessionChecked)
    + (remote ? activeRemoteWorkspaceIds : activeWorkspaceIds).length
  const privacyId = remote ? 'avenlo-memory-remote-privacy' : 'avenlo-memory-bailian-privacy'

  const storageCard = (
    <section className={css.card} aria-labelledby="avenlo-memory-storage-heading" data-memory-storage-card="">
      <div className={css.infoHeader}>
        <h3 id="avenlo-memory-storage-heading" className={css.infoTitle}>{t('memoryStorageGroup')}</h3>
        <p className={css.infoIntro}>{t('memoryStorageIntro')}</p>
      </div>
      {storageErrorText !== null && (
        <div className={css.stateRow} role="alert">
          <p className={css.error}>{storageErrorText}</p>
          <Button variant="outline" size="sm" onClick={refreshStorageDir}>{t('memorySettingsRetry')}</Button>
        </div>
      )}
      {storageErrorText === null && storagePendingTimedOut && storageDir === undefined && (
        <div className={css.stateRow} role="status">
          <p className={css.hint}>{t('memoryStoragePendingTimeout')}</p>
          <Button variant="outline" size="sm" onClick={refreshStorageDir}>{t('memorySettingsRetry')}</Button>
        </div>
      )}
      <div className={css.storageBody}>
        <div className={css.pathBox}>
          <div className={css.pathMeta}>
            <span className={css.pathCaption}>{t('memoryStoragePathLabel')}</span>
            {storageDir !== undefined ? (
              <code className={css.storagePathCode} title={storageDir} data-full-path={storageDir}>
                {formatCompactMemoryPath(storageDir)}
              </code>
            ) : (
              <code className={css.storagePathFallback}>{t('memoryStoragePathFallback')}</code>
            )}
          </div>
          <Button
            variant="outline"
            size="sm"
            disabled={storageDir === undefined || storageDir.trim().length === 0}
            title={storageDir === undefined ? t('memoryStoragePathFallback') : undefined}
            onClick={copyStoragePath}
          >
            {copiedPath ? t('memoryStorageCopied') : t('memoryStorageCopyPath')}
          </Button>
        </div>
        <h4 className={css.filesCaption}>{t('memoryStorageFilesHeading')}</h4>
        <ul className={css.fileList}>
          {STORAGE_FILE_CATEGORIES.map(item => (
            <li key={item.titleKey} className={css.fileItem}>
              <div className={css.fileCategoryHead}>
                <span className={css.fileCategoryTitle}>{t(item.titleKey)}</span>
                <span className={css.fileCategoryNote}>{t(item.noteKey)}</span>
              </div>
              <span className={css.fileDesc}>{t(item.descKey)}</span>
            </li>
          ))}
        </ul>
      </div>
    </section>
  )

  const renderApiProviderSelect = (): JSX.Element => (
    <SelectMenu
      id="avenlo-memory-api-provider"
      label={t('memoryApiProviderLabel')}
      value={activeApiProvider}
      disabled={disabled}
      options={apiProviderOptions}
      className={css.field}
      triggerClassName={css.selectMenuTrigger}
      onChange={handleApiProviderChange}
    />
  )

  const renderValueFields = (
    fields: readonly {
      id: string
      field: EmbeddingTextFieldKey
      labelKey: MemoryKey
      hintKey?: MemoryKey
      placeholderKey?: MemoryKey
      invalidLabelKey: MemoryKey
      valueState: typeof state.endpoint
    }[],
  ): JSX.Element => (
    <div className={css.localFields}>
      {fields.map(item => (
        <EmbeddingValueField
          key={item.id}
          id={item.id}
          field={item.field}
          label={t(item.labelKey)}
          hint={item.hintKey !== undefined ? t(item.hintKey) : undefined}
          placeholder={item.placeholderKey !== undefined ? t(item.placeholderKey) : undefined}
          overriddenLabel={t('memorySettingsOverridden')}
          resetLabel={t('memorySettingsReset')}
          invalidLabel={t(item.invalidLabelKey)}
          disabled={disabled}
          valueState={item.valueState}
          onEditField={handleEditTextField}
          onResetField={handleResetTextField}
        />
      ))}
    </div>
  )

  const scopeToggleRows: readonly {
    id: string
    labelKey: MemoryKey
    field: 'remoteAuthorizeGlobal' | 'authorizeGlobal' | 'remoteAuthorizeSession' | 'authorizeSession'
    checked: boolean
  }[] = [
    {
      id: remote ? 'avenlo-memory-remote-authorize-global' : 'avenlo-memory-authorize-global',
      labelKey: 'memoryAuthorizeGlobal',
      field: remote ? 'remoteAuthorizeGlobal' : 'authorizeGlobal',
      checked: globalChecked,
    },
    {
      id: remote ? 'avenlo-memory-remote-authorize-session' : 'avenlo-memory-authorize-session',
      labelKey: 'memoryAuthorizeSession',
      field: remote ? 'remoteAuthorizeSession' : 'authorizeSession',
      checked: sessionChecked,
    },
  ]

  const settingsFormLabels = {
    unavailable: t('memorySettingsUnavailable'),
    readOnly: t('memorySettingsReadOnly'),
    saveFailed: t('memorySettingsSaveFailed'),
    save: t('memorySettingsSave'),
    saving: t('memorySettingsSaving'),
  }

  return (
    <section className={css.page} aria-label={t('memorySettingsTitle')}>
      <header className={css.pageHeader}>
        <div className={css.pageHeading}>
          <h2>{t('memorySettingsTitle')}</h2>
        </div>
        {state.available && (
          <div className={css.statusWrap} data-tone={statusWarning ? 'warning' : undefined} role="status">
            <span>{t(state.dirty ? 'memoryPendingChanges' : statusKey)}</span>
          </div>
        )}
      </header>

      {state.available ? (
        <SettingsForm
          labels={settingsFormLabels}
          state={state}
          onSave={embedding.save}
          onDiscard={embedding.discard}
        >
          <section className={css.card} aria-labelledby="avenlo-memory-retrieval-heading">
            <div className={css.modeBlock}>
              <h3 id="avenlo-memory-retrieval-heading" className={css.modeLabel}>{t('memoryEmbeddingModeLabel')}</h3>
              <SegmentedControl
                id="avenlo-memory-embedding-mode"
                label={t('memoryEmbeddingModeLabel')}
                value={primaryMode}
                disabled={disabled}
                options={modeOptions}
                onChange={handlePrimaryModeChange}
                className={css.modeControl}
              />
            </div>

            <div
              id={`avenlo-memory-embedding-mode-${primaryMode}-panel`}
              role="tabpanel"
              aria-labelledby={`avenlo-memory-embedding-mode-${primaryMode}`}
              className={css.modePanel}
            >
              {primaryMode === 'api' && state.mode !== 'bailian' && renderApiProviderSelect()}

              <div className={css.modeSummary}>
                <p className={css.modeDesc}>{t(MODE_DESC_KEYS[state.mode])}</p>
              </div>

              {state.mode === 'bailian' && (
                <div className={css.fieldGridThree}>
                  {renderApiProviderSelect()}
                  <SelectMenu
                    id="avenlo-memory-bailian-region"
                    label={t('memoryBailianRegion')}
                    value={state.region}
                    disabled={disabled}
                    options={regionOptions}
                    className={css.field}
                    triggerClassName={css.selectMenuTrigger}
                    onChange={handleRegionChange}
                  />
                  <SelectMenu
                    id="avenlo-memory-bailian-model"
                    label={t('memoryBailianModel')}
                    value={state.bailianModel}
                    disabled={disabled}
                    options={modelOptions}
                    className={css.field}
                    triggerClassName={css.selectMenuTrigger}
                    onChange={handleBailianModelChange}
                  />
                </div>
              )}

              {state.showRemote && renderValueFields([
                { id: 'avenlo-memory-remote-endpoint', field: 'remoteEndpoint', labelKey: 'memoryRemoteEndpoint', hintKey: 'memoryRemoteEndpointHint', placeholderKey: 'memoryRemoteEndpointExample', invalidLabelKey: 'memoryRemoteInvalidEndpoint', valueState: state.remoteEndpoint },
                { id: 'avenlo-memory-remote-model', field: 'remoteModel', labelKey: 'memoryLocalModel', invalidLabelKey: 'memoryRemoteIncomplete', valueState: state.remoteModel },
                { id: 'avenlo-memory-remote-apikey-env', field: 'remoteApiKeyEnv', labelKey: 'memoryRemoteApiKeyEnv', hintKey: 'memoryRemoteApiKeyEnvHint', placeholderKey: 'memoryRemoteApiKeyEnvExample', invalidLabelKey: 'memoryRemoteApiKeyEnvInvalid', valueState: state.remoteApiKeyEnv },
                { id: 'avenlo-memory-remote-dimensions', field: 'remoteDimensions', labelKey: 'memoryLocalDimensions', hintKey: 'memoryLocalDimensionsHint', invalidLabelKey: 'memoryLocalInvalidDimensions', valueState: state.remoteDimensions },
              ])}

              {state.showLocal && renderValueFields([
                { id: 'avenlo-memory-local-endpoint', field: 'endpoint', labelKey: 'memoryLocalEndpoint', hintKey: 'memoryLocalEndpointHint', placeholderKey: 'memoryLocalEndpointExample', invalidLabelKey: 'memoryLocalInvalidEndpoint', valueState: state.endpoint },
                { id: 'avenlo-memory-local-model', field: 'model', labelKey: 'memoryLocalModel', invalidLabelKey: 'memoryLocalIncomplete', valueState: state.model },
                { id: 'avenlo-memory-local-dimensions', field: 'dimensions', labelKey: 'memoryLocalDimensions', hintKey: 'memoryLocalDimensionsHint', invalidLabelKey: 'memoryLocalInvalidDimensions', valueState: state.dimensions },
              ])}
            </div>

            {state.remoteIncomplete && (
              <p role="status" className={state.remoteEndpoint.text.trim() === '' && state.remoteModel.text.trim() === '' ? css.hint : css.error}>
                {t('memoryRemoteIncomplete')}
              </p>
            )}
            {state.incomplete && (
              <p
                role="status"
                className={
                  state.endpoint.text.trim() === '' && state.model.text.trim() === ''
                    ? css.hint
                    : css.error
                }
              >
                {t('memoryLocalIncomplete')}
              </p>
            )}
            <div className={css.modeBlock}>
              <h3 className={css.modeLabel}>{t('memoryRecallStrategyLabel')}</h3>
              <SegmentedControl
                id="avenlo-memory-recall-strategy"
                label={t('memoryRecallStrategyLabel')}
                value={state.recallStrategy}
                disabled={disabled}
                options={strategyOptions}
                onChange={handleRecallStrategyChange}
                className={css.modeControl}
              />
              <p className={css.hint} aria-live="polite">{t(recallStrategyDescKey)}</p>
            </div>
            {warmVectors !== undefined && state.configured && state.savedMode !== 'lexical' && (
              <div className={css.discardRow}>
                <Button variant="outline" size="sm" disabled={warmingVectors || state.saving} onClick={runWarmVectors}>
                  {warmingVectors ? t('memoryWarmVectorsBusy') : t('memoryWarmVectorsAction')}
                </Button>
                {warmStatusText !== null && <span role="status" className={css.hint}>{warmStatusText}</span>}
              </div>
            )}
          </section>
          {(state.mode === 'bailian' || remote) && (
            <section className={css.card} aria-labelledby="avenlo-memory-authorization-heading">
              <h3 id="avenlo-memory-authorization-heading" className={css.infoTitle}>{t('memoryAuthorizationGroup')}</h3>
              <p id={privacyId} className={css.privacyCallout}>
                {t(remote ? 'memoryRemotePrivacyNotice' : 'memoryBailianPrivacyNotice')}
              </p>
              <fieldset className={css.scopeSection} aria-labelledby="avenlo-memory-scope-heading">
                <div className={css.scopeInner}>
                  <div className={css.scopeHeader}>
                    <h4 id="avenlo-memory-scope-heading">{t(remote ? 'memoryRemoteScopeHeading' : 'memoryBailianScopeHeading')}</h4>
                    <span className={css.scopeCountTag}>
                      {selectedScopeCount > 0
                        ? t('memoryScopeSelectedCount', { count: selectedScopeCount })
                        : t('memoryScopeNoneSelected')}
                    </span>
                  </div>

                  <div className={css.scopeList}>
                    {scopeToggleRows.map(row => (
                      <div key={row.id} className={css.scopeRow}>
                        <ScopeToggleCheckbox
                          field={row.field}
                          checked={row.checked}
                          disabled={disabled}
                          label={t(row.labelKey)}
                          onToggle={handleScopeToggle}
                        />
                      </div>
                    ))}
                  </div>

                  <div className={css.workspaceSubsection}>
                    <h4 className={css.subsectionTitle}>{t('memoryWorkspaceScopesLabel')}</h4>
                    {workspaces.length === 0 ? (
                      <p className={css.hint}>{t('memoryNoRegisteredWorkspaces')}</p>
                    ) : (
                      <ul className={css.workspaceList}>
                        {workspaces.map(ws => (
                          <li key={ws.workspaceId} className={`${css.scopeRow} ${css.scopeWorkspaceRow}`}>
                            <WorkspaceScopeCheckbox
                              workspaceId={ws.workspaceId}
                              checked={selectedIds.includes(ws.workspaceId)}
                              disabled={disabled}
                              label={t(remote ? 'memoryRemoteAuthorizeWorkspaceItem' : 'memoryAuthorizeWorkspaceItem', { workspace: ws.title })}
                              onToggle={handleWorkspaceScopeToggle}
                            />
                            <code className={`${css.storagePathCode} ${css.workspacePath}`} title={ws.path} data-full-path={ws.path}>
                              {formatCompactMemoryPath(ws.path)}
                            </code>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              </fieldset>
            </section>
          )}
          {storageCard}
          {state.failed && (
            <div className={css.discardRow}>
              <Button variant="outline" size="sm" onClick={embedding.discard}>
                {t('memorySettingsDiscard')}
              </Button>
            </div>
          )}
        </SettingsForm>
      ) : (
        <>
          <section
            className={`${css.card} ${css.stateCard}`}
            role="status"
            aria-live="polite"
            data-memory-settings-state={formLoading ? (formPendingTimedOut ? 'timeout' : 'loading') : 'unavailable'}
          >
            {formLoading ? (
              formPendingTimedOut ? (
                <>
                  <p className={css.stateMessage}>{t('memorySettingsPendingTimeout')}</p>
                  <p className={css.stateHint}>{t('memorySettingsPendingHint')}</p>
                  <div className={css.stateRow}>
                    <Button variant="outline" size="sm" onClick={handleRetryUnavailable}>{t('memorySettingsRetry')}</Button>
                  </div>
                </>
              ) : (
                <>
                  <p className={css.stateHint}>{t('memorySettingsLoading')}</p>
                  <div className={css.skeletonBlock} aria-hidden="true" />
                  <div className={css.skeletonBlock} aria-hidden="true" />
                </>
              )
            ) : (
              <p className={css.stateMessage}>{t('memorySettingsUnavailable')}</p>
            )}
          </section>
          {storageCard}
        </>
      )}
    </section>
  )
}
