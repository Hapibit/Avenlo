/** Profile configuration card for optional cross-encoder reranking and independent Bailian workspace authorization. */
import { useCallback, useRef } from 'react'
import type * as React from 'react'
import type { KnowledgeRerankMode } from '@deepseek-ai/dsh-avenlo-knowledge/types'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-store'
import { SelectMenu, type SelectMenuOption } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import {
  Button,
  SegmentedControl,
  SettingsForm,
  SettingsValueField,
  StateDot,
  Tag,
  type SegmentedControlOption,
  type SettingsFormActions,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import css from './KnowledgeSettingsPage.module.css'
import type { KnowledgeUiKey, NS } from './locales.ts'
import { bailianRerankModels, type RerankSettingsState } from './rerank-settings.ts'
import { useDisabledSaveButtonHint } from './save-button-hint.ts'

/** Injected rerank form actions, state selector hook, optional selected workspace, and localized translator. */
export type KnowledgeRerankSettingsProps = PropsLocale<typeof NS> & {
  /** Staged form actions bound to `rerankMode`, `localRerank`, and `bailianRerank`. */
  readonly rerank: SettingsFormActions
  /** Selector hook over the projected rerank form state. */
  readonly useRerankSettings: SnapshotSelectorHook<RerankSettingsState>
  /** Currently selected workspace for independent Bailian rerank consent, if any. */
  readonly workspace?: { readonly workspaceId: string; readonly title: string }
}

const RERANK_DESC_KEYS: Readonly<Record<KnowledgeRerankMode, KnowledgeUiKey>> = {
  off: 'rerankModeOffDesc',
  local: 'rerankModeLocalDesc',
  bailian: 'rerankModeBailianDesc',
}

/**
 * Configure optional local or Model Studio cross-encoder reranking with isolated per-workspace outbound authorization.
 * @param props - Staged rerank form actions, state selector hook, selected workspace, and localized strings.
 * @returns Settings card for optional cross-encoder reranking.
 */
export function KnowledgeRerankSettings({
  rerank,
  useRerankSettings,
  workspace,
  t,
}: KnowledgeRerankSettingsProps): React.JSX.Element {
  const state = useRerankSettings(snapshot => snapshot)
  const disabled = !state.writable || state.saving
  const sectionRef = useRef<HTMLDetailsElement | null>(null)

  useDisabledSaveButtonHint({
    sectionRef,
    saveText: t('rerankSave'),
    savingText: t('rerankSaving'),
    readOnlyHint: t('rerankReadOnly'),
    invalidHint: t('settingsSaveInvalidHint'),
    cleanHint: t('settingsSaveCleanHint'),
    writable: state.writable,
    saving: state.saving,
    invalid: state.invalid,
    dirty: state.dirty,
    available: state.available,
  })

  const modeOptions: readonly SegmentedControlOption<KnowledgeRerankMode>[] = [
    { value: 'off', label: t('rerankOffChoice') },
    { value: 'local', label: t('rerankLocalChoice') },
    { value: 'bailian', label: t('rerankBailianChoice') },
  ]

  const regionOptions: readonly SelectMenuOption[] = [
    { value: 'beijing', label: t('embeddingRegionBeijing') },
    { value: 'singapore', label: t('embeddingRegionSingapore') },
  ]

  const modelOptions: readonly SelectMenuOption[] = bailianRerankModels.map(model => ({
    value: model,
    label: model,
  }))

  const handleModeChange = useCallback((next: string) => { rerank.edit('mode', next) }, [rerank])
  const handleRegionChange = useCallback((next: string) => { rerank.edit('region', next) }, [rerank])
  const handleBailianModelChange = useCallback((next: string) => { rerank.edit('bailianModel', next) }, [rerank])
  const handleEndpointEdit = useCallback((text: string) => { rerank.edit('endpoint', text) }, [rerank])
  const handleEndpointReset = useCallback(() => { rerank.resetField('endpoint') }, [rerank])
  const handleModelEdit = useCallback((text: string) => { rerank.edit('model', text) }, [rerank])
  const handleModelReset = useCallback(() => { rerank.resetField('model') }, [rerank])

  return (
    <details ref={sectionRef} className={css.optionDisclosure} aria-label={t('rerankTitle')}>
      <summary>
        <span className={css.optionTitle}>{t('rerankTitle')}</span>
        {state.available && (
          <span role="status">
            <Tag tone={state.configured ? 'success' : 'neutral'} className={css.statusTag}>
              <span className={css.statusInner}>
                <StateDot state={state.configured ? 'done' : 'idle'} size={8} />
                <span>{t(state.configured ? 'rerankConfigured' : 'rerankOffStatus')}</span>
              </span>
            </Tag>
          </span>
        )}
        {state.failed && <span className={css.error}>{t('rerankSaveFailed')}</span>}
      </summary>
      <SettingsForm
        labels={{
          unavailable: t('rerankUnavailable'),
          readOnly: t('rerankReadOnly'),
          saveFailed: t('rerankSaveFailed'),
          save: t('rerankSave'),
          saving: t('rerankSaving'),
        }}
        state={state}
        onSave={rerank.save}
        onDiscard={rerank.discard}
      >
        <div className={css.formStack}>
          <SegmentedControl
            id="knowledge-rerank-provider"
            label={t('rerankProvider')}
            value={state.mode}
            disabled={disabled}
            options={modeOptions}
            onChange={handleModeChange}
            className={css.modeControl}
          />
          <div
            id={`knowledge-rerank-provider-${state.mode}-panel`}
            role="tabpanel"
            aria-labelledby={`knowledge-rerank-provider-${state.mode}`}
            className={css.modePanel}
          >
            <p className={css.modeDesc}>{t(RERANK_DESC_KEYS[state.mode])}</p>

            {state.mode === 'bailian' && (
              <>
                <div className={css.fieldGrid}>
                  <SelectMenu
                    id="knowledge-rerank-bailian-region"
                    label={t('rerankBailianRegion')}
                    value={state.region}
                    disabled={disabled}
                    options={regionOptions}
                    onChange={handleRegionChange}
                  />
                  <SelectMenu
                    id="knowledge-rerank-bailian-model"
                    label={t('rerankBailianModel')}
                    value={state.bailianModel}
                    disabled={disabled}
                    options={modelOptions}
                    onChange={handleBailianModelChange}
                  />
                </div>
                <p id="knowledge-rerank-bailian-scope" className={css.callout}>{t('rerankBailianScope')}</p>
                {workspace === undefined ? (
                  <p className={css.hint}>{t('rerankBailianSelectWorkspace')}</p>
                ) : (
                  <label className={css.checkOptionRow}>
                    <input
                      id="knowledge-rerank-bailian-workspace"
                      type="checkbox"
                      className={css.checkbox}
                      disabled={disabled}
                      aria-describedby="knowledge-rerank-bailian-scope"
                      checked={state.workspaceIds.includes(workspace.workspaceId)}
                      onChange={(event) => {
                        const next = event.currentTarget.checked
                          ? [...state.workspaceIds, workspace.workspaceId]
                          : state.workspaceIds.filter(id => id !== workspace.workspaceId)
                        rerank.edit('workspaceIds', JSON.stringify(next))
                      }}
                    />
                    <span>{t('rerankBailianAuthorize', { workspace: workspace.title })}</span>
                  </label>
                )}
              </>
            )}

            {state.showLocal && (
              <div className={css.localFields}>
                <SettingsValueField
                  id="knowledge-rerank-endpoint"
                  label={t('rerankEndpoint')}
                  hint={t('rerankEndpointHint')}
                  placeholder={t('rerankEndpointExample')}
                  overriddenLabel={t('rerankOverridden')}
                  resetLabel={t('rerankReset')}
                  invalidLabel={t('rerankInvalidEndpoint')}
                  disabled={disabled}
                  {...state.endpoint}
                  onEdit={handleEndpointEdit}
                  onReset={handleEndpointReset}
                />
                <SettingsValueField
                  id="knowledge-rerank-model"
                  label={t('rerankModel')}
                  overriddenLabel={t('rerankOverridden')}
                  resetLabel={t('rerankReset')}
                  invalidLabel={t('rerankIncomplete')}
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
              {t('rerankIncomplete')}
            </p>
          )}
          {state.failed && (
            <div className={css.actions}>
              <Button variant="outline" size="sm" onClick={rerank.discard}>{t('rerankDiscard')}</Button>
            </div>
          )}
        </div>
      </SettingsForm>
    </details>
  )
}
