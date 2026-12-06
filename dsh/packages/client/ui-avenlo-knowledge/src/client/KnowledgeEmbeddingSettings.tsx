/** The profile's embedding configuration and explicit workspace permission. */
import type * as React from 'react'
import type { KnowledgeEmbeddingMode } from '@deepseek-ai/dsh-avenlo-knowledge/types'
import {
  Button,
  SegmentedControl,
  SettingsForm,
  SettingsValueField,
  StateDot,
  Tag,
  type SegmentedControlOption,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import css from './KnowledgeSettingsPage.module.css'
import { bailianEmbeddingModels } from './embedding-settings.ts'
import { KnowledgeSelectMenu, type KnowledgeSelectOption } from './KnowledgeSelectMenu.tsx'
import type { KnowledgeUiKey, NS } from './locales.ts'
import type { KnowledgeSettingsInjected } from './remote.ts'

type Props = Pick<InjectFace<KnowledgeSettingsInjected>, 'embedding' | 'useEmbeddingSettings'> & PropsLocale<typeof NS>
  & { readonly workspace?: { readonly workspaceId: string; readonly title: string } }

const EMBEDDING_DESC_KEYS: Readonly<Record<KnowledgeEmbeddingMode, KnowledgeUiKey>> = {
  lexical: 'embeddingModeLexicalDesc',
  local: 'embeddingModeLocalDesc',
  bailian: 'embeddingModeBailianDesc',
}

/**
 * Configure the knowledge retrieval provider and explicitly authorize the selected workspace for Bailian.
 * @param props - Staged embedding form actions, state hook, selected workspace, and locale translator.
 * @returns Settings card for lexical, local model, or Model Studio knowledge retrieval.
 */
export function KnowledgeEmbeddingSettings({ embedding, useEmbeddingSettings, t, workspace }: Props): React.JSX.Element {
  const state = useEmbeddingSettings(snapshot => snapshot)
  const disabled = !state.writable || state.saving
  const modeValue: KnowledgeEmbeddingMode =
    state.mode === 'local' || state.mode === 'bailian' ? state.mode : 'lexical'

  const modeOptions: readonly SegmentedControlOption<KnowledgeEmbeddingMode>[] = [
    { value: 'lexical', label: t('embeddingKeywordChoice') },
    { value: 'local', label: t('embeddingLocalChoice') },
    { value: 'bailian', label: t('embeddingBailianChoice') },
  ]

  const regionOptions: readonly KnowledgeSelectOption[] = [
    { value: 'beijing', label: t('embeddingRegionBeijing') },
    { value: 'singapore', label: t('embeddingRegionSingapore') },
  ]

  const modelOptions: readonly KnowledgeSelectOption[] = bailianEmbeddingModels.map(model => ({
    value: model,
    label: model,
  }))

  return (
    <section className={css.card} aria-label={t('embeddingTitle')}>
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
            onChange={(next) => { embedding.edit('mode', next) }}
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
                  <KnowledgeSelectMenu
                    id="knowledge-bailian-region"
                    label={t('embeddingBailianRegion')}
                    value={state.region}
                    disabled={disabled}
                    options={regionOptions}
                    onChange={(next) => { embedding.edit('region', next) }}
                  />
                  <KnowledgeSelectMenu
                    id="knowledge-bailian-model"
                    label={t('embeddingBailianModel')}
                    value={state.bailianModel}
                    disabled={disabled}
                    options={modelOptions}
                    onChange={(next) => { embedding.edit('bailianModel', next) }}
                  />
                </div>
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
                  onEdit={(text) => { embedding.edit('endpoint', text) }}
                  onReset={() => { embedding.resetField('endpoint') }}
                />
                <SettingsValueField
                  id="knowledge-embedding-model"
                  label={t('embeddingModel')}
                  overriddenLabel={t('embeddingOverridden')}
                  resetLabel={t('embeddingReset')}
                  invalidLabel={t('embeddingIncomplete')}
                  disabled={disabled}
                  {...state.model}
                  onEdit={(text) => { embedding.edit('model', text) }}
                  onReset={() => { embedding.resetField('model') }}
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
