/** System settings section for Avenlo long-term memory retrieval and 3-scope Bailian privacy controls. */
import { useEffect, useRef, useState, type JSX } from 'react'
import {
  Button,
  PathLabel,
  SegmentedControl,
  SettingsForm,
  SettingsValueField,
  StateDot,
  Tag,
  type SegmentedControlOption,
  type StateDotState,
  type TagTone,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { MemorySelectMenu, type MemorySelectOption } from './MemorySelectMenu.tsx'
import { isBailianScopeAuthorized, memoryBailianModels, type MemoryBailianRegion, type MemoryEmbeddingMode, type MemoryRecallStrategy } from './embedding-settings.ts'
import type { MemoryKey, NS } from './locales.ts'
import type { MemorySettingsInjected } from './types.ts'
import css from './MemorySettingsPage.module.css'

/** Runtime workspace list, localized copy, and staged memory embedding form bindings. */
export type MemorySettingsPageProps = Pick<PropsRuntime<'settings.section'>, 'useWorkspaces'>
  & PropsLocale<typeof NS>
  & InjectFace<MemorySettingsInjected>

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
  const [storageDir, setStorageDir] = useState<string | undefined>(undefined)
  const [copiedPath, setCopiedPath] = useState(false)
  const [warmingVectors, setWarmingVectors] = useState(false)
  const [warmStatusText, setWarmStatusText] = useState<string | null>(null)
  const copyTimerRef = useRef<number | undefined>(undefined)
  const warmAbortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    if (readStorageDir === undefined) return
    const controller = new AbortController()
    let active = true
    void readStorageDir(controller.signal)
      .then((dir) => {
        if (active && typeof dir === 'string' && dir.trim() !== '') {
          setStorageDir(dir)
        }
      })
      .catch(() => {})
    return () => {
      active = false
      controller.abort()
    }
  }, [readStorageDir])

  useEffect(() => () => {
    if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current)
    warmAbortRef.current?.abort()
  }, [])

  const runWarmVectors = (): void => {
    if (warmVectors === undefined || warmingVectors) return
    const controller = new AbortController()
    warmAbortRef.current = controller
    setWarmingVectors(true)
    setWarmStatusText(null)
    void warmVectors(controller.signal).then(
      (res) => {
        if (controller.signal.aborted) return
        setWarmStatusText(res.warmed > 0 ? t('memoryWarmVectorsDone', { count: res.warmed }) : t('memoryWarmVectorsUpToDate'))
      },
      () => {
        if (!controller.signal.aborted) setWarmStatusText(t('memoryWarmVectorsFailed'))
      },
    ).finally(() => {
      if (warmAbortRef.current === controller) warmAbortRef.current = null
      if (!controller.signal.aborted) setWarmingVectors(false)
    })
  }

  const copyStoragePath = (): void => {
    const value = storageDir ?? '~/.dsh/avenlo/memory'
    if (typeof navigator === 'undefined' || navigator.clipboard?.writeText === undefined) return
    void navigator.clipboard.writeText(value).then(() => {
      setCopiedPath(true)
      if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => { setCopiedPath(false) }, 1800)
    }).catch(() => {})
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

  const statusTone: TagTone = state.savedMode === 'bailian'
    ? (savedBailianAuthorized ? 'success' : 'warning')
    : state.savedMode === 'remote'
      ? (savedRemoteAuthorized && state.configured ? 'success' : 'warning')
      : state.savedMode === 'local' && state.configured
        ? 'success'
        : 'neutral'

  const statusDot: StateDotState = state.savedMode === 'bailian'
    ? (savedBailianAuthorized ? 'done' : 'warning')
    : state.savedMode === 'remote'
      ? (savedRemoteAuthorized && state.configured ? 'done' : 'warning')
      : state.savedMode === 'local' && state.configured
        ? 'done'
        : 'idle'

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

  const modeOptions: readonly SegmentedControlOption<MemoryEmbeddingMode>[] = [
    { value: 'lexical', label: t('memoryModeLexicalChoice') },
    { value: 'local', label: t('memoryModeLocalChoice') },
    { value: 'bailian', label: t('memoryModeBailianChoice') },
    { value: 'remote', label: t('memoryModeRemoteChoice') },
  ]
  const strategyOptions: readonly SegmentedControlOption<MemoryRecallStrategy>[] = [
    { value: 'model-first', label: t('memoryRecallModelFirst') },
    { value: 'embedding-only', label: t('memoryRecallEmbeddingOnly') },
    { value: 'lexical', label: t('memoryRecallLexicalOnly') },
  ]

  const regionOptions: readonly MemorySelectOption<MemoryBailianRegion>[] = [
    { value: 'beijing', label: t('memoryRegionBeijing') },
    { value: 'singapore', label: t('memoryRegionSingapore') },
  ]

  const modelOptions: readonly MemorySelectOption[] = memoryBailianModels.map(model => ({
    value: model,
    label: model,
  }))

  const selectedScopeCount = Number(state.authorizeGlobal) + Number(state.authorizeSession) + activeWorkspaceIds.length
  const selectedRemoteScopeCount = Number(state.remoteAuthorizeGlobal)
    + Number(state.remoteAuthorizeSession)
    + activeRemoteWorkspaceIds.length

  return (
    <section className={css.page} aria-label={t('memorySettingsTitle')}>
      <header className={css.pageHeader}>
        <div className={css.pageHeading}>
          <h2>{t('memorySettingsTitle')}</h2>
        </div>
        {state.available && (
          <div className={css.statusWrap} role="status">
            <Tag tone={statusTone} className={css.statusTag}>
              <span className={css.statusInner}>
                <StateDot state={statusDot} size={8} />
                <span>{t(statusKey)}</span>
              </span>
            </Tag>
          </div>
        )}
      </header>

      <section className={css.card} aria-label={t('memoryEmbeddingModeLabel')}>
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
          <div className={css.formStack}>
            <div className={css.modeBlock}>
              <span className={css.modeLabel} aria-hidden="true">{t('memoryEmbeddingModeLabel')}</span>
              <SegmentedControl
                id="avenlo-memory-embedding-mode"
                label={t('memoryEmbeddingModeLabel')}
                value={state.mode}
                disabled={disabled}
                options={modeOptions}
                onChange={(next) => { embedding.edit('mode', next) }}
                className={css.modeControl}
              />
            </div>

            <div
              id={`avenlo-memory-embedding-mode-${state.mode}-panel`}
              role="tabpanel"
              aria-labelledby={`avenlo-memory-embedding-mode-${state.mode}`}
              className={css.modePanel}
            >
              <div className={css.modeSummary}>
                <p className={css.modeDesc}>{t(MODE_DESC_KEYS[state.mode])}</p>
              </div>

              {state.mode === 'bailian' && (
                <>
                  <div className={css.fieldGrid}>
                    <MemorySelectMenu
                      id="avenlo-memory-bailian-region"
                      label={t('memoryBailianRegion')}
                      value={state.region}
                      disabled={disabled}
                      options={regionOptions}
                      onChange={(next) => { embedding.edit('region', next) }}
                    />
                    <MemorySelectMenu
                      id="avenlo-memory-bailian-model"
                      label={t('memoryBailianModel')}
                      value={state.bailianModel}
                      disabled={disabled}
                      options={modelOptions}
                      onChange={(next) => { embedding.edit('bailianModel', next) }}
                    />
                  </div>

                  <p id="avenlo-memory-bailian-privacy" className={css.privacyCallout}>
                    {t('memoryBailianPrivacyNotice')}
                  </p>

                  <fieldset className={css.scopeSection} aria-labelledby="avenlo-memory-bailian-scope-heading">
                    <div className={css.scopeInner}>
                      <div className={css.scopeHeader}>
                        <h4 id="avenlo-memory-bailian-scope-heading">{t('memoryBailianScopeHeading')}</h4>
                        <Tag tone={selectedScopeCount > 0 ? 'info' : 'quiet'} className={css.scopeCountTag}>
                          {selectedScopeCount > 0
                            ? t('memoryScopeSelectedCount', { count: selectedScopeCount })
                            : t('memoryScopeNoneSelected')}
                        </Tag>
                      </div>

                      <div className={css.scopeList}>
                        <label className={css.scopeRow}>
                          <input
                            id="avenlo-memory-authorize-global"
                            type="checkbox"
                            className={css.checkbox}
                            disabled={disabled}
                            aria-label={t('memoryAuthorizeGlobal')}
                            aria-describedby="avenlo-memory-bailian-privacy"
                            checked={state.authorizeGlobal}
                            onChange={(event) => {
                              embedding.edit('authorizeGlobal', String(event.currentTarget.checked))
                            }}
                          />
                          <span className={css.scopeText}>
                            <span className={css.scopeTitle}>{t('memoryAuthorizeGlobal')}</span>
                          </span>
                        </label>

                        <label className={css.scopeRow}>
                          <input
                            id="avenlo-memory-authorize-session"
                            type="checkbox"
                            className={css.checkbox}
                            disabled={disabled}
                            aria-label={t('memoryAuthorizeSession')}
                            aria-describedby="avenlo-memory-bailian-privacy"
                            checked={state.authorizeSession}
                            onChange={(event) => {
                              embedding.edit('authorizeSession', String(event.currentTarget.checked))
                            }}
                          />
                          <span className={css.scopeText}>
                            <span className={css.scopeTitle}>{t('memoryAuthorizeSession')}</span>
                          </span>
                        </label>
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
                                    aria-label={t('memoryAuthorizeWorkspaceItem', { workspace: ws.title })}
                                    aria-describedby="avenlo-memory-bailian-privacy"
                                    checked={state.workspaceIds.includes(ws.workspaceId)}
                                    onChange={(event) => {
                                      const checked = event.currentTarget.checked
                                      updateWorkspaceSelection(previous => (checked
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
                </>
              )}

              {state.showRemote && (
                <>
                  <div className={css.localFields}>
                    <SettingsValueField
                      id="avenlo-memory-remote-endpoint"
                      label={t('memoryRemoteEndpoint')}
                      hint={t('memoryRemoteEndpointHint')}
                      placeholder={t('memoryRemoteEndpointExample')}
                      overriddenLabel={t('memorySettingsOverridden')}
                      resetLabel={t('memorySettingsReset')}
                      invalidLabel={t('memoryRemoteInvalidEndpoint')}
                      disabled={disabled}
                      {...state.remoteEndpoint}
                      onEdit={(text) => { embedding.edit('remoteEndpoint', text) }}
                      onReset={() => { embedding.resetField('remoteEndpoint') }}
                    />
                    <SettingsValueField
                      id="avenlo-memory-remote-model"
                      label={t('memoryLocalModel')}
                      overriddenLabel={t('memorySettingsOverridden')}
                      resetLabel={t('memorySettingsReset')}
                      invalidLabel={t('memoryRemoteIncomplete')}
                      disabled={disabled}
                      {...state.remoteModel}
                      onEdit={(text) => { embedding.edit('remoteModel', text) }}
                      onReset={() => { embedding.resetField('remoteModel') }}
                    />
                    <SettingsValueField
                      id="avenlo-memory-remote-apikey-env"
                      label={t('memoryRemoteApiKeyEnv')}
                      hint={t('memoryRemoteApiKeyEnvHint')}
                      placeholder={t('memoryRemoteApiKeyEnvExample')}
                      overriddenLabel={t('memorySettingsOverridden')}
                      resetLabel={t('memorySettingsReset')}
                      invalidLabel={t('memoryRemoteApiKeyEnvInvalid')}
                      disabled={disabled}
                      {...state.remoteApiKeyEnv}
                      onEdit={(text) => { embedding.edit('remoteApiKeyEnv', text) }}
                      onReset={() => { embedding.resetField('remoteApiKeyEnv') }}
                    />
                    <SettingsValueField
                      id="avenlo-memory-remote-dimensions"
                      label={t('memoryLocalDimensions')}
                      hint={t('memoryLocalDimensionsHint')}
                      overriddenLabel={t('memorySettingsOverridden')}
                      resetLabel={t('memorySettingsReset')}
                      invalidLabel={t('memoryLocalInvalidDimensions')}
                      disabled={disabled}
                      {...state.remoteDimensions}
                      onEdit={(text) => { embedding.edit('remoteDimensions', text) }}
                      onReset={() => { embedding.resetField('remoteDimensions') }}
                    />
                  </div>
                  <p id="avenlo-memory-remote-privacy" className={css.privacyCallout}>
                    {t('memoryRemotePrivacyNotice')}
                  </p>
                  <fieldset className={css.scopeSection} aria-labelledby="avenlo-memory-remote-scope-heading">
                    <div className={css.scopeInner}>
                      <div className={css.scopeHeader}>
                        <h4 id="avenlo-memory-remote-scope-heading">{t('memoryRemoteScopeHeading')}</h4>
                        <Tag tone={selectedRemoteScopeCount > 0 ? 'info' : 'quiet'} className={css.scopeCountTag}>
                          {selectedRemoteScopeCount > 0
                            ? t('memoryScopeSelectedCount', { count: selectedRemoteScopeCount })
                            : t('memoryScopeNoneSelected')}
                        </Tag>
                      </div>
                      <div className={css.scopeList}>
                        <label className={css.scopeRow}>
                          <input
                            id="avenlo-memory-remote-authorize-global"
                            type="checkbox"
                            className={css.checkbox}
                            disabled={disabled}
                            aria-label={t('memoryAuthorizeGlobal')}
                            aria-describedby="avenlo-memory-remote-privacy"
                            checked={state.remoteAuthorizeGlobal}
                            onChange={(event) => { embedding.edit('remoteAuthorizeGlobal', String(event.currentTarget.checked)) }}
                          />
                          <span className={css.scopeText}><span className={css.scopeTitle}>{t('memoryAuthorizeGlobal')}</span></span>
                        </label>
                        <label className={css.scopeRow}>
                          <input
                            id="avenlo-memory-remote-authorize-session"
                            type="checkbox"
                            className={css.checkbox}
                            disabled={disabled}
                            aria-label={t('memoryAuthorizeSession')}
                            aria-describedby="avenlo-memory-remote-privacy"
                            checked={state.remoteAuthorizeSession}
                            onChange={(event) => { embedding.edit('remoteAuthorizeSession', String(event.currentTarget.checked)) }}
                          />
                          <span className={css.scopeText}><span className={css.scopeTitle}>{t('memoryAuthorizeSession')}</span></span>
                        </label>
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
                                    aria-label={t('memoryRemoteAuthorizeWorkspaceItem', { workspace: ws.title })}
                                    aria-describedby="avenlo-memory-remote-privacy"
                                    checked={state.remoteWorkspaceIds.includes(ws.workspaceId)}
                                    onChange={(event) => {
                                      const checked = event.currentTarget.checked
                                      updateRemoteWorkspaceSelection(previous => (checked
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
                </>
              )}

              {state.showLocal && (
                <div className={css.localFields}>
                  <SettingsValueField
                    id="avenlo-memory-local-endpoint"
                    label={t('memoryLocalEndpoint')}
                    hint={t('memoryLocalEndpointHint')}
                    placeholder={t('memoryLocalEndpointExample')}
                    overriddenLabel={t('memorySettingsOverridden')}
                    resetLabel={t('memorySettingsReset')}
                    invalidLabel={t('memoryLocalInvalidEndpoint')}
                    disabled={disabled}
                    {...state.endpoint}
                    onEdit={(text) => { embedding.edit('endpoint', text) }}
                    onReset={() => { embedding.resetField('endpoint') }}
                  />
                  <SettingsValueField
                    id="avenlo-memory-local-model"
                    label={t('memoryLocalModel')}
                    overriddenLabel={t('memorySettingsOverridden')}
                    resetLabel={t('memorySettingsReset')}
                    invalidLabel={t('memoryLocalIncomplete')}
                    disabled={disabled}
                    {...state.model}
                    onEdit={(text) => { embedding.edit('model', text) }}
                    onReset={() => { embedding.resetField('model') }}
                  />
                  <SettingsValueField
                    id="avenlo-memory-local-dimensions"
                    label={t('memoryLocalDimensions')}
                    hint={t('memoryLocalDimensionsHint')}
                    overriddenLabel={t('memorySettingsOverridden')}
                    resetLabel={t('memorySettingsReset')}
                    invalidLabel={t('memoryLocalInvalidDimensions')}
                    disabled={disabled}
                    {...state.dimensions}
                    onEdit={(text) => { embedding.edit('dimensions', text) }}
                    onReset={() => { embedding.resetField('dimensions') }}
                  />
                </div>
              )}
            </div>

            {state.remoteIncomplete && (
              <p role="status" className={state.remoteEndpoint.text.trim() === '' && state.remoteModel.text.trim() === '' ? css.hint : css.error}>
                {t('memoryRemoteIncomplete')}
              </p>
            )}
            <div className={css.modeBlock}>
              <span className={css.modeLabel} aria-hidden="true">{t('memoryRecallStrategyLabel')}</span>
              <SegmentedControl
                id="avenlo-memory-recall-strategy"
                label={t('memoryRecallStrategyLabel')}
                value={state.recallStrategy}
                disabled={disabled}
                options={strategyOptions}
                onChange={(next) => { embedding.edit('recallStrategy', next) }}
                className={css.modeControl}
              />
              <p className={css.hint}>{t(RECALL_STRATEGY_DESC_KEYS[state.recallStrategy])}</p>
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
            {state.failed && (
              <div className={css.discardRow}>
                <Button variant="outline" size="sm" onClick={embedding.discard}>
                  {t('memorySettingsDiscard')}
                </Button>
              </div>
            )}
          </div>
        </SettingsForm>
      </section>

      <section className={css.card} aria-labelledby="avenlo-memory-storage-heading" data-memory-storage-card="">
        <div className={css.infoHeader}>
          <h3 id="avenlo-memory-storage-heading" className={css.infoTitle}>{t('memoryStorageHeading')}</h3>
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
          <Button variant="outline" size="sm" onClick={copyStoragePath}>
            {copiedPath ? t('memoryStorageCopied') : t('memoryStorageCopyPath')}
          </Button>
        </div>
        <div className={css.fileListBlock}>
          <span className={css.filesCaption}>{t('memoryStorageFilesHeading')}</span>
          <ul className={css.fileList}>
            <li className={css.fileItem}>
              <code className={css.fileName}>memories.json</code>
              <span className={css.fileDesc}>{t('memoryFileMemoriesDesc')}</span>
            </li>
            <li className={css.fileItem}>
              <code className={css.fileName}>recent.json</code>
              <span className={css.fileDesc}>{t('memoryFileRecentDesc')}</span>
            </li>
            <li className={css.fileItem}>
              <code className={css.fileName}>memory-preferences.json</code>
              <span className={css.fileDesc}>{t('memoryFilePreferencesDesc')}</span>
            </li>
            <li className={css.fileItem}>
              <code className={css.fileName}>{t('memoryFileCardsName')}</code>
              <span className={css.fileDesc}>{t('memoryFileCardsDesc')}</span>
            </li>
            <li className={css.fileItem}>
              <code className={css.fileName}>memory-ops.jsonl</code>
              <span className={css.fileDesc}>{t('memoryFileOpsDesc')}</span>
            </li>
            <li className={css.fileItem}>
              <code className={css.fileName}>memory-index.sqlite</code>
              <span className={css.fileDesc}>{t('memoryFileIndexDbDesc')}</span>
            </li>
            <li className={css.fileItem}>
              <code className={css.fileName}>memory-vectors.sqlite</code>
              <span className={css.fileDesc}>{t('memoryFileVectorsDesc')}</span>
            </li>
            <li className={css.fileItem}>
              <code className={css.fileName}>{t('memoryFilePersonaName')}</code>
              <span className={css.fileDesc}>{t('memoryFilePersonaDesc')}</span>
            </li>
          </ul>
        </div>
      </section>

      <section className={css.card} aria-labelledby="avenlo-memory-relations-heading" data-memory-relations-card="">
        <h3 id="avenlo-memory-relations-heading" className={css.infoTitle}>{t('memoryRelationsHeading')}</h3>
        <div className={css.relationList}>
          <div className={css.relationItem}>
            <h4 className={css.relationTitle}>{t('memoryRelationsRoleTitle')}</h4>
            <p className={css.relationBody}>{t('memoryRelationsRoleBody')}</p>
          </div>
          <div className={css.relationItem}>
            <h4 className={css.relationTitle}>{t('memoryRelationsActorsTitle')}</h4>
            <p className={css.relationBody}>{t('memoryRelationsActorsBody')}</p>
          </div>
          <div className={css.relationItem}>
            <h4 className={css.relationTitle}>{t('memoryRelationsPrivacyTitle')}</h4>
            <p className={css.relationBody}>{t('memoryRelationsPrivacyBody')}</p>
          </div>
        </div>
      </section>
    </section>
  )
}
