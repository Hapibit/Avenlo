/**
 * Official-DeepSeek first-run step. Readiness comes from the same
 * provider/settings/credential join as the Models page: any provider the user
 * can already talk to ends the step, and only a user with none is offered the
 * official DeepSeek route. The step reuses that page's credential editor in
 * the onboarding plugin's shared modal, so the key is entered once.
 */
import type { TrackProductEvent } from '@deepseek-ai/dsh-client-product-analytics/client'
import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { SegmentedControl } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsRuntime, PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots'
import type { ModelsSettingsState, ModelsSettingsStore } from './store.ts'
import { onboardingReadiness } from './store.ts'
import type { ModelsOperations } from './operations.ts'
import type { SettingsSchemaOperations } from './schema-operations.ts'
import { ProviderEditor } from './ProviderEditor.tsx'
import type {} from './slot-contract.ts'
import type { en } from './locales.ts'
import { OnboardingModal } from './OnboardingModal.tsx'
import sectionStyles from './ModelsSection.module.css'
import styles from './DeepSeekOnboardingDialog.module.css'

/** Registration-side dependencies of {@link DeepSeekOnboardingDialog}. */
export interface DeepSeekOnboardingInjected {
  /** Desktop-only event collection. */
  track?: TrackProductEvent
  /** Whether first-run setup should show automatically. Explicit requests remain available. */
  automatic: boolean
  hooks: {
    /** Shared Models-page join state, bound by the slot renderer. */
    models: SnapshotStore<ModelsSettingsState>
  }
  /** Shared Models-page join controller. */
  controller: ModelsSettingsStore
  /** The Host operations the reused Models credential editor writes through. */
  operations: ModelsOperations
  /** Settings schema and immutable path callbacks. */
  schema: SettingsSchemaOperations
  /** Feature copy. */
  t: (key: keyof typeof en) => string
}

/** Slot owner props plus the feature's injected dependencies. */
export type DeepSeekOnboardingDialogProps =
  PropsRuntime<'settings.onboarding'> & PropsRenderSlots<'settings.models.sign-in'> & InjectFace<DeepSeekOnboardingInjected>

/* v8 ignore next 3 -- closed-union defaults only defend future source widening */
function assertNever(_value: never): never {
  throw new Error('unexpected DeepSeek onboarding state')
}

type OnboardingProviderChoice = 'deepseek' | 'bailian'

const BAILIAN_DEFAULT_MODEL = 'qwen3.8-omni-flash'

/**
 * Prompt a first-run user for the official DeepSeek or Alibaba Bailian credential
 * while no provider can serve requests and a supported credential is writable.
 * @param props - settings-shell owner state and Models feature dependencies.
 * @returns the onboarding modal or null when onboarding needs no intervention.
 */
export function DeepSeekOnboardingDialog(props: DeepSeekOnboardingDialogProps): ReactNode {
  const { complete, openSection, controller, useModels, operations, schema, t, renderSlot, automatic, explicit = false } = props
  const [apiKey, setApiKey] = useState(explicit)
  const [selectedProvider, setSelectedProvider] = useState<OnboardingProviderChoice>('deepseek')
  const [editorBusy, setEditorBusy] = useState(false)
  const state = useModels(snapshot => snapshot)
  const readiness = onboardingReadiness(state)

  const deepSeekRow = state.rows.find(candidate =>
    candidate.entry.provider === 'deepseek-official'
    && candidate.entry.settingsNs === 'llm-deepseek'
    && candidate.entry.settingsPath.length === 0)
  const deepSeekNamespace = state.namespaces.get('llm-deepseek')
  const deepSeekOption = deepSeekRow !== undefined && deepSeekNamespace !== undefined
    ? { row: deepSeekRow, namespace: deepSeekNamespace }
    : undefined

  const bailianRow = state.rows.find(candidate =>
    candidate.entry.provider === 'aliyun-bailian'
    && candidate.entry.settingsNs === 'llm-pi-ai'
    && candidate.entry.settingsPath.length === 2
    && candidate.entry.settingsPath[0] === 'providers'
    && candidate.entry.settingsPath[1] === 'aliyun-bailian')
  const bailianNamespace = state.namespaces.get('llm-pi-ai')
  const bailianOption = bailianRow !== undefined && bailianNamespace !== undefined
    ? { row: bailianRow, namespace: bailianNamespace }
    : undefined

  const activeDeepSeekOption = deepSeekOption?.row.entry.active === true ? deepSeekOption : undefined
  const activeBailianOption = bailianOption?.row.entry.active === true ? bailianOption : undefined
  const effectiveDeepSeek = activeDeepSeekOption ?? (activeBailianOption === undefined ? deepSeekOption : undefined)
  const effectiveBailian = activeBailianOption
    ?? (activeDeepSeekOption === undefined && effectiveDeepSeek === undefined ? bailianOption : undefined)

  const hasBoth = effectiveDeepSeek !== undefined && effectiveBailian !== undefined
  const activeKey: OnboardingProviderChoice = selectedProvider === 'bailian' && effectiveBailian !== undefined
    ? 'bailian'
    : effectiveDeepSeek !== undefined ? 'deepseek' : 'bailian'
  const active = activeKey === 'bailian' ? effectiveBailian : effectiveDeepSeek
  const missingRow = state.status === 'ready' && active === undefined

  useEffect(() => {
    if ((automatic || explicit) && state.status === 'idle') void controller.load()
  }, [controller, state.status, automatic, explicit])

  useEffect(() => {
    if (
      (!automatic && !explicit)
      || readiness.kind === 'adapter-absent'
      || (!explicit && readiness.kind === 'provider-ready')
      || readiness.kind === 'unavailable'
      || (explicit && missingRow)
    ) complete()
  }, [complete, readiness.kind, explicit, automatic, missingRow])

  if (!automatic && !explicit) return null

  switch (readiness.kind) {
    case 'loading':
    case 'adapter-absent':
    case 'unavailable':
      return null
    case 'provider-ready':
      if (!explicit) return null
      break
    case 'credential-missing':
      break
    /* v8 ignore next -- every current readiness variant is handled above */
    default:
      return assertNever(readiness)
  }

  /* v8 ignore next 2 -- credential-missing is derived only from these exact joined rows. */
  if (active === undefined) return null

  const finishCredential = (changed: boolean): void => {
    if (!changed) {
      complete()
      return
    }
    if (active.row.entry.provider === 'aliyun-bailian') {
      void (async () => {
        try {
          const failure = await operations.setDefaultModel?.({
            provider: 'aliyun-bailian',
            model: BAILIAN_DEFAULT_MODEL,
          })
          if (failure !== undefined) console.warn('[ui-settings-models] setDefaultModel failed:', failure)
        } catch (error) {
          console.warn('[ui-settings-models] setDefaultModel threw:', error)
        } finally {
          void controller.load()
          if (explicit) complete()
        }
      })()
      return
    }
    void controller.load()
    if (explicit) complete()
  }

  const editor = (
    <OnboardingModal title={t('onboardingTitle')}>
      <p className={styles.description}>{t('onboardingDescription')}</p>
      {hasBoth && (
        <SegmentedControl
          id="onboarding-provider"
          value={activeKey}
          label={t('onboardingProviderLabel')}
          disabled={editorBusy}
          className={styles.providerSwitch}
          options={[
            { value: 'deepseek', label: t('onboardingProviderDeepSeek') },
            { value: 'bailian', label: t('onboardingProviderBailian') },
          ]}
          onChange={setSelectedProvider}
        />
      )}
      <div
        id={hasBoth ? `onboarding-provider-${activeKey}-panel` : undefined}
        role={hasBoth ? 'tabpanel' : undefined}
        aria-labelledby={hasBoth ? `onboarding-provider-${activeKey}` : undefined}
        className={styles.editor}
      >
        <ProviderEditor
          key={active.row.entry.provider}
          provider={active.row.entry.provider}
          displayName={active.row.entry.displayName}
          namespace={active.namespace}
          schema={schema}
          settingsPath={active.row.entry.settingsPath}
          operations={operations}
          t={t}
          readOnly={false}
          hideTitle
          credentialOnly
          onSubmitCredential={() => { props.track?.('api_key_save_click', {}) }}
          onBusyChange={setEditorBusy}
          credentialRequired
          autoFocusCredential
          cancelLabelKey="onboardingLater"
          submitLabelKey="onboardingSave"
          submitBusyLabelKey="onboardingSaving"
          leadingAction={(
            <button
              type="button"
              className={sectionStyles['secondaryButton']}
              onClick={() => {
                complete()
                openSection('models')
              }}
            >
              {t('onboardingOtherProvider')}
            </button>
          )}
          onClose={finishCredential}
        />
      </div>
    </OnboardingModal>
  )
  return apiKey ? editor : renderSlot('settings.models.sign-in', { complete, useApiKey: () => { setApiKey(true) } }, { fallback: editor })
}
