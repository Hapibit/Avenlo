/** The profile's embedding configuration and explicit workspace permission. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import type {
  KnowledgeEmbeddingMode,
  LocalEmbeddingCandidate,
  LocalEmbeddingProbeOutcome,
  LocalEmbeddingRuntimeKind,
} from '@deepseek-ai/dsh-avenlo-knowledge/types'
import { SelectMenu, type SelectMenuOption } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import {
  Button,
  SegmentedControl,
  SettingsForm,
  SettingsValueField,
  StateDot,
  Tag,
  type SegmentedControlOption,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import css from './KnowledgeSettingsPage.module.css'
import { bailianEmbeddingModels } from './embedding-settings.ts'
import { formatKnowledgeError, type KnowledgeUiKey, type NS } from './locales.ts'
import type { KnowledgeSettingsInjected } from './remote.ts'
import { useDisabledSaveButtonHint } from './save-button-hint.ts'

/** Props for the knowledge embedding provider settings card. */
export type KnowledgeEmbeddingSettingsProps =
  Pick<
    InjectFace<KnowledgeSettingsInjected>,
    'embedding' | 'useEmbeddingSettings' | 'discoverLocalEmbeddings' | 'testEmbeddingConnection'
  >
  & PropsLocale<typeof NS>
  & { readonly workspace?: { readonly workspaceId: string; readonly title: string } }

type LocalDiscoveryState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'scanning' }
  | { readonly kind: 'ready'; readonly candidates: readonly LocalEmbeddingCandidate[] }
  | { readonly kind: 'no-embedding-model'; readonly runtimes: readonly LocalEmbeddingRuntimeKind[] }
  | { readonly kind: 'unreachable' }
  | { readonly kind: 'error'; readonly message: string }

type EmbeddingProbeState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'testing' }
  | { readonly kind: 'ok'; readonly dimensions: number; readonly latencyMs: number }
  | { readonly kind: 'error'; readonly message: string }

const BAILIAN_PROBE_ENDPOINTS: Readonly<Record<string, string>> = {
  beijing: 'https://dashscope.aliyuncs.com/compatible-mode/v1/embeddings',
  singapore: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/embeddings',
}

const EMBEDDING_DESC_KEYS: Readonly<Record<KnowledgeEmbeddingMode, KnowledgeUiKey>> = {
  lexical: 'embeddingModeLexicalDesc',
  local: 'embeddingModeLocalDesc',
  bailian: 'embeddingModeBailianDesc',
}

const RUNTIME_NAME_KEYS: Readonly<Record<LocalEmbeddingRuntimeKind, KnowledgeUiKey>> = {
  ollama: 'embeddingRuntimeOllama',
  lmstudio: 'embeddingRuntimeLmStudio',
  'openai-compatible': 'embeddingRuntimeOpenAiCompatible',
}

function summarizeLocalEmbeddingDiscovery(
  outcomes: readonly LocalEmbeddingProbeOutcome[],
): Exclude<LocalDiscoveryState, { readonly kind: 'idle' | 'scanning' | 'error' }> {
  const candidates: LocalEmbeddingCandidate[] = []
  const seenCandidates = new Set<string>()
  const noModelRuntimes: LocalEmbeddingRuntimeKind[] = []
  const seenRuntimes = new Set<LocalEmbeddingRuntimeKind>()

  for (const outcome of outcomes) {
    if (outcome.status === 'ready') {
      for (const candidate of outcome.models) {
        const key = JSON.stringify([candidate.endpoint, candidate.model])
        if (seenCandidates.has(key)) continue
        seenCandidates.add(key)
        candidates.push(candidate)
      }
    } else if (outcome.status === 'reachable-no-embedding-model') {
      if (!seenRuntimes.has(outcome.runtime)) {
        seenRuntimes.add(outcome.runtime)
        noModelRuntimes.push(outcome.runtime)
      }
    }
  }

  if (candidates.length > 0) {
    return { kind: 'ready', candidates }
  }
  if (noModelRuntimes.length > 0) {
    return { kind: 'no-embedding-model', runtimes: noModelRuntimes }
  }
  return { kind: 'unreachable' }
}

/**
 * Configure the knowledge retrieval provider and explicitly authorize the selected workspace for Bailian.
 * @param props - Staged embedding form actions, state hook, optional local discovery RPC, selected workspace, and locale translator.
 * @returns Settings card for lexical, local model, or Model Studio knowledge retrieval.
 */
export function KnowledgeEmbeddingSettings({
  embedding,
  useEmbeddingSettings,
  discoverLocalEmbeddings,
  testEmbeddingConnection,
  t,
  workspace,
}: KnowledgeEmbeddingSettingsProps): React.JSX.Element {
  const state = useEmbeddingSettings(snapshot => snapshot)
  const disabled = !state.writable || state.saving
  const modeValue: KnowledgeEmbeddingMode =
    state.mode === 'local' || state.mode === 'bailian' ? state.mode : 'lexical'
  const [discovery, setDiscovery] = useState<LocalDiscoveryState>({ kind: 'idle' })
  const [probe, setProbe] = useState<EmbeddingProbeState>({ kind: 'idle' })
  const sectionRef = useRef<HTMLElement | null>(null)
  const activeScan = useRef<AbortController | undefined>(undefined)
  const activeProbe = useRef<AbortController | undefined>(undefined)

  useDisabledSaveButtonHint({
    sectionRef,
    saveText: t('embeddingSave'),
    savingText: t('embeddingSaving'),
    readOnlyHint: t('embeddingReadOnly'),
    invalidHint: t('settingsSaveInvalidHint'),
    cleanHint: t('settingsSaveCleanHint'),
    writable: state.writable,
    saving: state.saving,
    invalid: state.invalid,
    dirty: state.dirty,
    available: state.available,
  })

  useEffect(() => () => {
    activeScan.current?.abort()
    activeScan.current = undefined
    activeProbe.current?.abort()
    activeProbe.current = undefined
  }, [])

  useEffect(() => {
    if (state.showLocal) return
    if (activeScan.current !== undefined) {
      activeScan.current.abort()
      activeScan.current = undefined
      setDiscovery({ kind: 'idle' })
    }
  }, [state.showLocal])

  useEffect(() => {
    if (activeProbe.current !== undefined) {
      activeProbe.current.abort()
      activeProbe.current = undefined
    }
    setProbe(current => (current.kind === 'idle' ? current : { kind: 'idle' }))
  }, [modeValue, state.endpoint.text, state.model.text, state.region, state.bailianModel])

  const localEndpoint = state.endpoint.text.trim()
  const localModel = state.model.text.trim()
  const canTestLocal = localEndpoint.length > 0 && localModel.length > 0 && !state.endpoint.invalid
  const bailianEndpoint = BAILIAN_PROBE_ENDPOINTS[state.region]
  const canTestBailian = bailianEndpoint !== undefined && state.bailianModel.trim().length > 0

  const runDiscovery = useCallback(async (): Promise<void> => {
    if (discoverLocalEmbeddings === undefined || activeScan.current !== undefined || disabled) return
    const controller = new AbortController()
    activeScan.current = controller
    setDiscovery({ kind: 'scanning' })
    try {
      const outcomes = await discoverLocalEmbeddings(controller.signal)
      if (!controller.signal.aborted) {
        setDiscovery(summarizeLocalEmbeddingDiscovery(outcomes))
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setDiscovery({ kind: 'error', message: formatKnowledgeError(error, t) })
      }
    } finally {
      if (activeScan.current === controller) {
        activeScan.current = undefined
      }
    }
  }, [disabled, discoverLocalEmbeddings, t])

  const runConnectionTest = useCallback(async (): Promise<void> => {
    if (testEmbeddingConnection === undefined || activeProbe.current !== undefined || disabled) return
    let request: { readonly provider: string; readonly endpoint: string; readonly model: string } | undefined
    if (state.showLocal) {
      if (!canTestLocal) return
      request = { provider: 'local', endpoint: localEndpoint, model: localModel }
    } else if (modeValue === 'bailian' && bailianEndpoint !== undefined) {
      const model = state.bailianModel.trim()
      if (model.length === 0) return
      request = { provider: 'bailian', endpoint: bailianEndpoint, model }
    }
    if (request === undefined) return
    const controller = new AbortController()
    activeProbe.current = controller
    setProbe({ kind: 'testing' })
    try {
      const result = await testEmbeddingConnection(request, controller.signal)
      if (!controller.signal.aborted) {
        if (result.ok) {
          setProbe({ kind: 'ok', dimensions: result.dimensions, latencyMs: result.latencyMs })
        } else {
          setProbe({ kind: 'error', message: t('embeddingTestFailed', { error: result.error }) })
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setProbe({ kind: 'error', message: formatKnowledgeError(error, t) })
      }
    } finally {
      if (activeProbe.current === controller) {
        activeProbe.current = undefined
      }
    }
  }, [
    bailianEndpoint,
    canTestLocal,
    disabled,
    localEndpoint,
    localModel,
    modeValue,
    state.bailianModel,
    state.showLocal,
    t,
    testEmbeddingConnection,
  ])

  const handleModeChange = useCallback((next: KnowledgeEmbeddingMode) => { embedding.edit('mode', next) }, [embedding])
  const handleRegionChange = useCallback((next: string) => { embedding.edit('region', next) }, [embedding])
  const handleBailianModelChange = useCallback((next: string) => { embedding.edit('bailianModel', next) }, [embedding])
  const handleTestConnection = useCallback(() => { void runConnectionTest() }, [runConnectionTest])
  const handleScanLocal = useCallback(() => { void runDiscovery() }, [runDiscovery])
  const handleEndpointEdit = useCallback((text: string) => { embedding.edit('endpoint', text) }, [embedding])
  const handleEndpointReset = useCallback(() => { embedding.resetField('endpoint') }, [embedding])
  const handleModelEdit = useCallback((text: string) => { embedding.edit('model', text) }, [embedding])
  const handleModelReset = useCallback(() => { embedding.resetField('model') }, [embedding])

  const modeOptions: readonly SegmentedControlOption<KnowledgeEmbeddingMode>[] = [
    { value: 'lexical', label: t('embeddingKeywordChoice') },
    { value: 'local', label: t('embeddingLocalChoice') },
    { value: 'bailian', label: t('embeddingBailianChoice') },
  ]

  const regionOptions: readonly SelectMenuOption[] = [
    { value: 'beijing', label: t('embeddingRegionBeijing') },
    { value: 'singapore', label: t('embeddingRegionSingapore') },
  ]

  const modelOptions: readonly SelectMenuOption[] = bailianEmbeddingModels.map(model => ({
    value: model,
    label: model,
  }))

  return (
    <section ref={sectionRef} className={css.card} aria-label={t('embeddingTitle')}>
      <div className={css.cardHeader}>
        <h3>{t('embeddingTitle')}</h3>
        {state.available && (
          <div role="status">
            <Tag tone={state.configured ? 'success' : 'neutral'} className={css.statusTag}>
              <span className={css.statusInner}>
                <StateDot state={state.configured ? 'done' : 'idle'} size={8} />
                <span>{t(state.configured ? 'embeddingConfigured' : 'embeddingLexical')}</span>
              </span>
            </Tag>
          </div>
        )}
      </div>
      <SettingsForm
        labels={{
          unavailable: t('embeddingUnavailable'),
          readOnly: t('embeddingReadOnly'),
          saveFailed: t('embeddingSaveFailed'),
          save: t('embeddingSave'),
          saving: t('embeddingSaving'),
        }}
        state={state}
        onSave={embedding.save}
        onDiscard={embedding.discard}
      >
        <div className={css.formStack}>
          <SegmentedControl
            id="knowledge-embedding-provider"
            label={t('embeddingProvider')}
            value={modeValue}
            disabled={disabled}
            options={modeOptions}
            onChange={handleModeChange}
            className={css.modeControl}
          />
          <div
            id={`knowledge-embedding-provider-${modeValue}-panel`}
            role="tabpanel"
            aria-labelledby={`knowledge-embedding-provider-${modeValue}`}
            className={css.modePanel}
          >
            <p className={css.modeDesc}>{t(EMBEDDING_DESC_KEYS[modeValue])}</p>

            {modeValue === 'bailian' && (
              <>
                <div className={css.fieldGrid}>
                  <SelectMenu
                    id="knowledge-bailian-region"
                    label={t('embeddingBailianRegion')}
                    value={state.region}
                    disabled={disabled}
                    options={regionOptions}
                    onChange={handleRegionChange}
                  />
                  <SelectMenu
                    id="knowledge-bailian-model"
                    label={t('embeddingBailianModel')}
                    value={state.bailianModel}
                    disabled={disabled}
                    options={modelOptions}
                    onChange={handleBailianModelChange}
                  />
                </div>
                {testEmbeddingConnection !== undefined && (
                  <div className={css.discoveryBox}>
                    <div className={css.discoveryHeader}>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={disabled || probe.kind === 'testing' || !canTestBailian}
                        title={
                          !state.writable
                            ? t('embeddingReadOnly')
                            : !canTestBailian && probe.kind !== 'testing'
                              ? t('embeddingTestBailianDisabledHint')
                              : undefined
                        }
                        onClick={handleTestConnection}
                      >
                        {t(probe.kind === 'testing' ? 'embeddingTestingConnection' : 'embeddingTestConnection')}
                      </Button>
                    </div>
                    {probe.kind === 'ok' && (
                      <p role="status" className={css.probeSuccess}>
                        {t('embeddingTestSuccess', { dimensions: probe.dimensions, latencyMs: probe.latencyMs })}
                      </p>
                    )}
                    {probe.kind === 'error' && (
                      <p role="alert" className={css.error}>{probe.message}</p>
                    )}
                  </div>
                )}
                <p id="knowledge-bailian-scope" className={css.callout}>{t('embeddingBailianScope')}</p>
                {workspace === undefined ? (
                  <p className={css.hint}>{t('embeddingBailianSelectWorkspace')}</p>
                ) : (
                  <label className={css.checkOptionRow}>
                    <input
                      id="knowledge-bailian-workspace"
                      type="checkbox"
                      className={css.checkbox}
                      disabled={disabled}
                      aria-describedby="knowledge-bailian-scope"
                      checked={state.workspaceIds.includes(workspace.workspaceId)}
                      onChange={(event) => {
                        const next = event.currentTarget.checked
                          ? [...state.workspaceIds, workspace.workspaceId]
                          : state.workspaceIds.filter(id => id !== workspace.workspaceId)
                        embedding.edit('workspaceIds', JSON.stringify(next))
                      }}
                    />
                    <span>{t('embeddingBailianAuthorize', { workspace: workspace.title })}</span>
                  </label>
                )}
                <p className={css.hint}>{t('embeddingBailianConnection')}</p>
              </>
            )}

            {state.showLocal && (
              <div className={css.localFields}>
                {(discoverLocalEmbeddings !== undefined || testEmbeddingConnection !== undefined) && (
                  <div className={css.discoveryBox}>
                    <div className={css.discoveryHeader}>
                      {discoverLocalEmbeddings !== undefined && (
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={disabled || discovery.kind === 'scanning'}
                          onClick={handleScanLocal}
                        >
                          {t(discovery.kind === 'scanning' ? 'embeddingScanningLocal' : 'embeddingScanLocal')}
                        </Button>
                      )}
                      {testEmbeddingConnection !== undefined && (
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={disabled || probe.kind === 'testing' || !canTestLocal}
                          title={
                            !state.writable
                              ? t('embeddingReadOnly')
                              : !canTestLocal && probe.kind !== 'testing'
                                ? t('embeddingTestLocalDisabledHint')
                                : undefined
                          }
                          onClick={handleTestConnection}
                        >
                          {t(probe.kind === 'testing' ? 'embeddingTestingConnection' : 'embeddingTestConnection')}
                        </Button>
                      )}
                    </div>
                    {probe.kind === 'ok' && (
                      <p role="status" className={css.probeSuccess}>
                        {t('embeddingTestSuccess', { dimensions: probe.dimensions, latencyMs: probe.latencyMs })}
                      </p>
                    )}
                    {probe.kind === 'error' && (
                      <p role="alert" className={css.error}>{probe.message}</p>
                    )}
                    {discovery.kind === 'ready' && (
                      <div className={css.discoveryResult}>
                        <p role="status" className={css.hint}>{t('embeddingDiscoveryReadyHint')}</p>
                        <div className={css.candidatePills} role="group" aria-label={t('embeddingDiscoveryCandidatesLabel')}>
                          {discovery.candidates.map((candidate) => {
                            const selected = state.endpoint.text.trim() === candidate.endpoint
                              && state.model.text.trim() === candidate.model
                            const candidateText = t('embeddingDiscoveryCandidateLabel', {
                              runtime: t(RUNTIME_NAME_KEYS[candidate.runtime]),
                              model: candidate.model,
                            })
                            return (
                              <button
                                key={`${candidate.runtime}:${candidate.endpoint}:${candidate.model}`}
                                type="button"
                                disabled={disabled}
                                aria-pressed={selected}
                                className={selected ? `${css.candidatePill} ${css.candidatePillSelected}` : css.candidatePill}
                                title={candidate.endpoint}
                                onClick={() => {
                                  embedding.edit('endpoint', candidate.endpoint)
                                  embedding.edit('model', candidate.model)
                                }}
                              >
                                {candidateText}
                              </button>
                            )
                          })}
                        </div>
                      </div>
                    )}
                    {discovery.kind === 'no-embedding-model' && (
                      <p role="status" className={css.callout}>
                        {t('embeddingDiscoveryNoModel', {
                          runtimes: discovery.runtimes
                            .map(runtime => t(RUNTIME_NAME_KEYS[runtime]))
                            .join(t('embeddingDiscoveryRuntimeSeparator')),
                        })}
                      </p>
                    )}
                    {discovery.kind === 'unreachable' && (
                      <p role="status" className={css.hint}>{t('embeddingDiscoveryUnreachable')}</p>
                    )}
                    {discovery.kind === 'error' && (
                      <p role="alert" className={css.error}>{discovery.message}</p>
                    )}
                  </div>
                )}
                <SettingsValueField
                  id="knowledge-embedding-endpoint"
                  label={t('embeddingEndpoint')}
                  hint={t('embeddingEndpointHint')}
                  placeholder={t('embeddingEndpointExample')}
                  overriddenLabel={t('embeddingOverridden')}
                  resetLabel={t('embeddingReset')}
                  invalidLabel={t('embeddingInvalidEndpoint')}
                  disabled={disabled}
                  {...state.endpoint}
                  onEdit={handleEndpointEdit}
                  onReset={handleEndpointReset}
                />
                <SettingsValueField
                  id="knowledge-embedding-model"
                  label={t('embeddingModel')}
                  overriddenLabel={t('embeddingOverridden')}
                  resetLabel={t('embeddingReset')}
                  invalidLabel={t('embeddingIncomplete')}
                  disabled={disabled}
                  {...state.model}
                  onEdit={handleModelEdit}
                  onReset={handleModelReset}
                />
              </div>
            )}
          </div>
          {state.incomplete && (
            <p
              className={state.endpoint.text.trim() === '' && state.model.text.trim() === '' ? css.hint : css.error}
              role="status"
            >
              {t('embeddingIncomplete')}
            </p>
          )}
          {state.failed && (
            <div className={css.actions}>
              <Button variant="outline" size="sm" onClick={embedding.discard}>{t('embeddingDiscard')}</Button>
            </div>
          )}
          <p className={css.hint}>{t('embeddingTestHint')}</p>
        </div>
      </SettingsForm>
    </section>
  )
}
