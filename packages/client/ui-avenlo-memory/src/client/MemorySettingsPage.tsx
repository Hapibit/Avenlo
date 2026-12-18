/** System settings section for Avenlo long-term memory retrieval and 3-scope Bailian privacy controls. */
import { useEffect, useRef, useState, type JSX } from 'react'
import {
  Button,
  PathLabel,
  SegmentedControl,
  SelectMenu,
  SettingsForm,
  SettingsValueField,
  StateDot,
  useAbortableResource,
  type SegmentedControlOption,
  type SelectMenuOption,
  type StateDotState,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { isBailianScopeAuthorized, memoryBailianModels, type MemoryBailianRegion, type MemoryEmbeddingMode, type MemoryRecallStrategy } from './embedding-settings.ts'
import type { MemoryKey, NS } from './locales.ts'
import type { MemorySettingsInjected } from './types.ts'
import css from './MemorySettingsPage.module.css'

/** Runtime workspace list, localized copy, and staged memory embedding form bindings. */
export type MemorySettingsPageProps = Pick<PropsRuntime<'settings.section'>, 'useWorkspaces'>
  & PropsLocale<typeof NS>
  & InjectFace<MemorySettingsInjected>

type PrimaryRetrievalMode = 'lexical' | 'api'
type ApiEmbeddingProvider = Exclude<MemoryEmbeddingMode, 'lexical'>

const MODE_DESC_KEYS: Readonly<Record<MemoryEmbeddingMode, MemoryKey>> = {
  lexical: 'memoryModeLexicalDesc',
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

/**
 * Render the system settings panel for Avenlo memory retrieval modes and per-scope cloud consent.
 * @param props - Workspace hook, locale translator, and staged `avenlo-memory` settings bindings.
 * @returns Accessible settings section for lexical, local loopback, and Bailian hybrid memory recall.
 */
export function MemorySettingsPage({
  useWorkspaces,
  embedding,
  useEmbeddingSettings,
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
    state.mode !== 'lexical'
      ? state.mode
      : state.savedMode !== 'lexical'
        ? state.savedMode
        : state.remoteEndpoint.text.trim() !== ''
          ? 'remote'
          : state.endpoint.text.trim() !== ''
            ? 'local'
            : 'bailian',
  )
  if (state.mode !== 'lexical') {
    lastApiProviderRef.current = state.mode
  }
  const copyTimerRef = useRef<number | undefined>(undefined)

  const { data: rawStorageDir } = useAbortableResource(
    signal => (readStorageDir === undefined ? Promise.resolve(undefined) : readStorageDir(signal)),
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

  useEffect(() => () => {
    if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current)
  }, [])

  const runWarmVectors = (): void => {
    if (warmVectors === undefined || warmingVectors) return
    setWarmStatusText(null)
    refreshWarmVectors()
  }

  const copyStoragePath = (): void => {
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
  }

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

  const statusDot: StateDotState = state.savedMode === 'bailian'
    ? (savedBailianAuthorized ? 'done' : 'warning')
    : state.savedMode === 'remote'
      ? (savedRemoteAuthorized && state.configured ? 'done' : 'warning')
      : 'done'

  const updateWorkspaceSelection = (updater: (previous: readonly string[]) => readonly string[]): void => {
    const next = updater(workspaceIdsRef.current)
    workspaceIdsRef.current = next
    embedding.edit('workspaceIds', JSON.stringify(next))
  }
  const updateRemoteWorkspaceSelection = (updater: (previous: readonly string[]) => readonly string[]): void => {
    const next = updater(remoteWorkspaceIdsRef.current)
    remoteWorkspaceIdsRef.current = next
    embedding.edit('remoteWorkspaceIds', JSON.stringify(next))
  }

  const primaryMode: PrimaryRetrievalMode = state.mode === 'lexical' ? 'lexical' : 'api'
  const activeApiProvider: ApiEmbeddingProvider = state.mode === 'lexical' ? lastApiProviderRef.current : state.mode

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
      <div className={css.pathBox}>
        <div className={css.pathMeta}>
          <span className={css.pathCaption}>{t('memoryStoragePathLabel')}</span>
          {storageDir !== undefined ? (
            <code className={css.storagePathCode} title={storageDir}>{storageDir}</code>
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
      <details className={css.fileDisclosure}>
        <summary className={css.fileDisclosureSummary}>
          <span className={css.filesCaption}>{t('memoryStorageFilesHeading')}</span>
        </summary>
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
      </details>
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
      onChange={(next) => {
        lastApiProviderRef.current = next
        embedding.edit('mode', next)
      }}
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
        <SettingsValueField
          key={item.id}
          id={item.id}
          label={t(item.labelKey)}
          {...(item.hintKey !== undefined ? { hint: t(item.hintKey) } : {})}
          {...(item.placeholderKey !== undefined ? { placeholder: t(item.placeholderKey) } : {})}
          overriddenLabel={t('memorySettingsOverridden')}
          resetLabel={t('memorySettingsReset')}
          invalidLabel={t(item.invalidLabelKey)}
          disabled={disabled}
          {...item.valueState}
          onEdit={(text) => { embedding.edit(item.field, text) }}
          onReset={() => { embedding.resetField(item.field) }}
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

  return (
    <section className={css.page} aria-label={t('memorySettingsTitle')}>
      <header className={css.pageHeader}>
        <div className={css.pageHeading}>
          <h2>{t('memorySettingsTitle')}</h2>
        </div>
        {state.available && (
          <div className={css.statusWrap} role="status">
            <StateDot state={state.dirty ? 'warning' : statusDot} size={8} />
            <span>{t(state.dirty ? 'memoryPendingChanges' : statusKey)}</span>
          </div>
        )}
      </header>

      <SettingsForm
        labels={{
          unavailable: t('memorySettingsUnavailable'),
          readOnly: t('memorySettingsReadOnly'),
          saveFailed: t('memorySettingsSaveFailed'),
          save: t('memorySettingsSave'),
          saving: t('memorySettingsSaving'),
        }}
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
              onChange={(next) => {
                if (next === 'lexical') {
                  embedding.edit('mode', 'lexical')
                } else {
                  embedding.edit('mode', lastApiProviderRef.current)
                }
              }}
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
                  onChange={(next) => { embedding.edit('region', next) }}
                />
                <SelectMenu
                  id="avenlo-memory-bailian-model"
                  label={t('memoryBailianModel')}
                  value={state.bailianModel}
                  disabled={disabled}
                  options={modelOptions}
                  className={css.field}
                  triggerClassName={css.selectMenuTrigger}
                  onChange={(next) => { embedding.edit('bailianModel', next) }}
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
          <div className={css.modeBlock}>
            <h3 className={css.modeLabel}>{t('memoryRecallStrategyLabel')}</h3>
            <SegmentedControl
              id="avenlo-memory-recall-strategy"
              label={t('memoryRecallStrategyLabel')}
              value={state.recallStrategy}
              disabled={disabled}
              options={strategyOptions}
              onChange={(next) => { embedding.edit('recallStrategy', next) }}
              className={css.modeControl}
            />
            <p className={css.hint} aria-live="polite">{t(RECALL_STRATEGY_DESC_KEYS[state.recallStrategy])}</p>
          </div>
          {warmVectors !== undefined && state.configured && state.savedMode !== 'lexical' && (
            <div className={css.discardRow}>
              <Button variant="outline" size="sm" disabled={warmingVectors || state.saving} onClick={runWarmVectors}>
                {warmingVectors ? t('memoryWarmVectorsBusy') : t('memoryWarmVectorsAction')}
              </Button>
              {warmStatusText !== null && <span role="status" className={css.hint}>{warmStatusText}</span>}
            </div>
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
                    <label key={row.id} className={css.scopeRow}>
                      <input
                        id={row.id}
                        type="checkbox"
                        className={css.checkbox}
                        disabled={disabled}
                        aria-label={t(row.labelKey)}
                        aria-describedby={privacyId}
                        checked={row.checked}
                        onChange={(event) => {
                          embedding.edit(row.field, String(event.currentTarget.checked))
                        }}
                      />
                      <span className={css.scopeText}>
                        <span className={css.scopeTitle}>{t(row.labelKey)}</span>
                      </span>
                    </label>
                  ))}
                </div>

                <div className={css.workspaceSubsection}>
                  <h4 className={css.subsectionTitle}>{t('memoryWorkspaceScopesLabel')}</h4>
                  {workspaces.length === 0 ? (
                    <p className={css.hint}>{t('memoryNoRegisteredWorkspaces')}</p>
                  ) : (
                    <ul className={css.workspaceList}>
                      {workspaces.map(ws => (
                        <li key={ws.workspaceId}>
                          <label className={css.scopeRow}>
                            <input
                              type="checkbox"
                              className={css.checkbox}
                              disabled={disabled}
                              aria-label={t(remote ? 'memoryRemoteAuthorizeWorkspaceItem' : 'memoryAuthorizeWorkspaceItem', { workspace: ws.title })}
                              aria-describedby={privacyId}
                              checked={selectedIds.includes(ws.workspaceId)}
                              onChange={(event) => {
                                const checked = event.currentTarget.checked
                                updateSelection(previous => (checked
                                  ? (previous.includes(ws.workspaceId) ? previous : [...previous, ws.workspaceId])
                                  : previous.filter(id => id !== ws.workspaceId)))
                              }}
                            />
                            <span className={css.scopeText}>
                              <span className={css.scopeTitle}>{ws.title}</span>
                              <PathLabel path={ws.path} className={css.workspacePath} />
                            </span>
                          </label>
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

      {!state.available && storageCard}
    </section>
  )
}
