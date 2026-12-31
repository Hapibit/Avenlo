/**
 * Single vendor-neutral first-run onboarding wizard shared across Web and Desktop.
 * Readiness derives from the same provider/settings/credential join as the Models
 * page: any usable provider ends the step immediately, so a Desktop user who
 * already configured a provider never sees a second blocking modal.
 */
import type { TrackProductEvent } from '@deepseek-ai/dsh-client-product-analytics/client'
import type { SettingsPathOpView } from '@deepseek-ai/dsh-api-remotes/client'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { KeyboardEvent, ReactNode, SyntheticEvent } from 'react'
import type { ObservableSnapshot, SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsRuntime, PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots/client'
import { apiKeyFailure } from './apiKey.ts'
import type { ModelsSettingsState, ModelsSettingsStore } from './store.ts'
import { deriveKeyRef, onboardingReadiness, PI_AI_ADAPTER_NS } from './store.ts'
import type { ModelsOperations } from './operations.ts'
import type { SettingsSchemaOperations } from './schema-operations.ts'
import type {} from './slot-contract.ts'
import type { en } from './locales.ts'
import { OnboardingModal } from './OnboardingModal.tsx'
import styles from './DeepSeekOnboardingDialog.module.css'

/** Preset descriptor for one of the eight equal-parity first-run providers. */
interface OnboardingProviderPreset {
  readonly id: 'anthropic' | 'bailian' | 'deepseek' | 'gemini' | 'openai' | 'zhipu' | 'ollama' | 'custom'
  readonly provider: string
  readonly settingsNs: string
  readonly settingsPath: readonly string[]
  readonly apiKeyEnv?: string
  readonly defaultBaseUrl: string
  readonly api?: string
  readonly keyRequired: boolean
  readonly showBaseUrl: boolean
  readonly showModel: boolean
  readonly needsModel: boolean
  readonly labelKey: keyof typeof en
}

const ONBOARDING_PROVIDERS: readonly OnboardingProviderPreset[] = [
  {
    id: 'anthropic', provider: 'anthropic', settingsNs: PI_AI_ADAPTER_NS, settingsPath: ['providers', 'anthropic'],
    apiKeyEnv: 'ANTHROPIC_API_KEY', defaultBaseUrl: 'https://api.anthropic.com',
    keyRequired: true, showBaseUrl: false, showModel: false, needsModel: false,
    labelKey: 'onboardingProviderAnthropic',
  },
  {
    id: 'bailian', provider: 'aliyun-bailian', settingsNs: PI_AI_ADAPTER_NS, settingsPath: ['providers', 'aliyun-bailian'],
    apiKeyEnv: 'DASHSCOPE_API_KEY', defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    api: 'openai-completions', keyRequired: true, showBaseUrl: false, showModel: false, needsModel: false,
    labelKey: 'onboardingProviderBailian',
  },
  {
    id: 'deepseek', provider: 'deepseek-official', settingsNs: 'llm-deepseek', settingsPath: [],
    apiKeyEnv: 'DEEPSEEK_API_KEY', defaultBaseUrl: 'https://api.deepseek.com/anthropic',
    keyRequired: true, showBaseUrl: false, showModel: false, needsModel: false,
    labelKey: 'onboardingProviderDeepseek',
  },
  {
    id: 'gemini', provider: 'google', settingsNs: PI_AI_ADAPTER_NS, settingsPath: ['providers', 'google'],
    apiKeyEnv: 'GEMINI_API_KEY', defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    keyRequired: true, showBaseUrl: false, showModel: false, needsModel: false,
    labelKey: 'onboardingProviderGemini',
  },
  {
    id: 'openai', provider: 'openai', settingsNs: PI_AI_ADAPTER_NS, settingsPath: ['providers', 'openai'],
    apiKeyEnv: 'OPENAI_API_KEY', defaultBaseUrl: 'https://api.openai.com/v1',
    keyRequired: true, showBaseUrl: false, showModel: false, needsModel: false,
    labelKey: 'onboardingProviderOpenai',
  },
  {
    id: 'zhipu', provider: 'zai-coding-cn', settingsNs: PI_AI_ADAPTER_NS, settingsPath: ['providers', 'zai-coding-cn'],
    apiKeyEnv: 'ZAI_CODING_CN_API_KEY', defaultBaseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
    keyRequired: true, showBaseUrl: false, showModel: false, needsModel: false,
    labelKey: 'onboardingProviderZhipu',
  },
  {
    id: 'ollama', provider: 'ollama', settingsNs: PI_AI_ADAPTER_NS, settingsPath: ['providers', 'ollama'],
    defaultBaseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions',
    keyRequired: false, showBaseUrl: true, showModel: true, needsModel: false,
    labelKey: 'onboardingProviderOllama',
  },
  {
    id: 'custom', provider: 'custom', settingsNs: PI_AI_ADAPTER_NS, settingsPath: ['providers', 'custom'],
    apiKeyEnv: 'CUSTOM_API_KEY', defaultBaseUrl: '', api: 'openai-completions',
    keyRequired: false, showBaseUrl: true, showModel: true, needsModel: true,
    labelKey: 'onboardingProviderCustom',
  },
]

function isHttpUrl(value: string): boolean {
  try {
    const protocol = new URL(value).protocol
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

/** Registration-side dependencies of {@link ProviderOnboardingDialog}. */
export interface ProviderOnboardingInjected {
  /** Optional product event callback. */
  track?: TrackProductEvent
  hooks: {
    /** Shared Models-page join state, bound by the slot renderer. */
    models: SnapshotStore<ModelsSettingsState>
    /**
     * Whether first-run setup should show automatically; read once on mount so a
     * later config update never dismisses an active wizard mid-entry.
     */
    automatic: ObservableSnapshot<boolean>
  }
  /** Shared Models-page join controller. */
  controller: ModelsSettingsStore
  /** Host settings and credential mutation callbacks. */
  operations: ModelsOperations
  /** Settings schema and immutable path callbacks. */
  schema: SettingsSchemaOperations
  /** Feature copy. */
  t: (key: keyof typeof en) => string
}

/** Slot owner props plus the wizard's injected dependencies. */
export type ProviderOnboardingDialogProps =
  PropsRuntime<'settings.onboarding'> & PropsRenderSlots<'settings.models.sign-in'> & InjectFace<ProviderOnboardingInjected>

/** Backward-compatible type aliases for existing imports. */
export type DeepSeekOnboardingInjected = ProviderOnboardingInjected
/** Backward-compatible props alias for existing imports. */
export type DeepSeekOnboardingDialogProps = ProviderOnboardingDialogProps

/**
 * Render the single 30-second vendor-neutral onboarding wizard while no provider
 * is usable and settings/credentials can be written.
 * @param props - settings-shell owner state and Models feature dependencies.
 * @returns the onboarding modal or null when no intervention is needed.
 */
export function ProviderOnboardingDialog(props: ProviderOnboardingDialogProps): ReactNode {
  const { complete, openSection, controller, useModels, useAutomatic, operations, schema, t, explicit = false } = props
  const automaticOnMount = useAutomatic(value => value)
  const [automatic] = useState(automaticOnMount)
  const state = useModels(snapshot => snapshot)
  const readiness = onboardingReadiness(state)
  const [selectedId, setSelectedId] = useState<OnboardingProviderPreset['id']>('anthropic')
  const [apiKey, setApiKey] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [modelId, setModelId] = useState('')
  const [status, setStatus] = useState<'draft' | 'saving' | 'saved'>('draft')
  const [error, setError] = useState('')
  // Tracks the exact settings payload already committed so retrying a failed
  // credential write never re-submits a stale revision (settings-conflict).
  const [committedTarget, setCommittedTarget] = useState<string | null>(null)
  const didInitialFocus = useRef(false)
  const keyInputRef = useRef<HTMLInputElement | null>(null)
  const urlInputRef = useRef<HTMLInputElement | null>(null)
  const modelInputRef = useRef<HTMLInputElement | null>(null)

  const selected = ONBOARDING_PROVIDERS.find(item => item.id === selectedId) ?? ONBOARDING_PROVIDERS[0]
  if (selected === undefined) throw new Error('missing onboarding provider preset')

  useEffect(() => {
    if ((automatic || explicit) && state.status === 'idle') void controller.load()
  }, [controller, state.status, automatic, explicit])

  useEffect(() => {
    if (
      (!automatic && !explicit)
      || readiness.kind === 'adapter-absent'
      || (!explicit && readiness.kind === 'provider-ready')
      || readiness.kind === 'unavailable'
    ) complete()
  }, [complete, readiness.kind, explicit, automatic])

  useEffect(() => {
    if (didInitialFocus.current) return
    if (status === 'draft' && (readiness.kind === 'credential-missing' || (explicit && readiness.kind === 'provider-ready'))) {
      didInitialFocus.current = true
      if (selected.showBaseUrl) urlInputRef.current?.focus()
      else keyInputRef.current?.focus()
    }
  }, [readiness.kind, explicit, selected.showBaseUrl, status])

  const openModelsSettings = useCallback((): void => {
    complete()
    openSection('models')
  }, [complete, openSection])

  const selectProvider = useCallback((option: OnboardingProviderPreset): void => {
    if (status === 'saving') return
    setSelectedId(option.id)
    setApiKey('')
    setBaseUrl(option.defaultBaseUrl)
    setModelId('')
    setCommittedTarget(null)
    setError('')
    setStatus('draft')
  }, [status])

  const onProviderKeyDown = useCallback((event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const delta = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1
      : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0
    if (delta === 0) return
    event.preventDefault()
    const next = ONBOARDING_PROVIDERS[(index + delta + ONBOARDING_PROVIDERS.length) % ONBOARDING_PROVIDERS.length]
    if (next === undefined) return
    selectProvider(next)
    document.getElementById(`onboarding-provider-${next.id}`)?.focus()
  }, [selectProvider])

  const trimmedKey = apiKey.trim()
  const trimmedUrl = baseUrl.trim()
  const trimmedModel = modelId.trim()
  const canSubmit = status !== 'saving'
    && (!selected.keyRequired || trimmedKey.length > 0)
    && (!selected.showBaseUrl || trimmedUrl.length > 0)
    && (!selected.needsModel || trimmedModel.length > 0)

  const handleSubmit = useCallback(async (event: SyntheticEvent): Promise<void> => {
    event.preventDefault()
    if (status === 'saving') return
    if (selected.showBaseUrl && !isHttpUrl(trimmedUrl)) {
      setError(t('onboardingUrlInvalid'))
      urlInputRef.current?.focus()
      return
    }
    if (selected.needsModel && trimmedModel.length === 0) {
      setError(t('onboardingModelRequired'))
      modelInputRef.current?.focus()
      return
    }
    if (selected.keyRequired && trimmedKey.length === 0) {
      setError(t('keyRequired'))
      keyInputRef.current?.focus()
      return
    }
    if (trimmedKey.length > 0) {
      const invalidKey = apiKeyFailure(trimmedKey)
      if (invalidKey !== undefined) {
        setError(t(invalidKey))
        keyInputRef.current?.focus()
        return
      }
    }

    setStatus('saving')
    setError('')

    const matchedRow = state.rows.find(row => row.entry.provider === selected.provider)
    const targetNs = matchedRow !== undefined && matchedRow.entry.settingsNs !== ''
      ? matchedRow.entry.settingsNs
      : selected.settingsNs
    const targetPath = matchedRow !== undefined && matchedRow.entry.settingsNs !== ''
      ? matchedRow.entry.settingsPath
      : selected.settingsPath
    const nsView = state.namespaces.get(targetNs)
    const existingProfile = nsView === undefined ? undefined : schema.getPath(nsView.value, targetPath)
    const existingRef = typeof existingProfile === 'object' && existingProfile !== null
      && typeof (existingProfile as { apiKeyEnv?: unknown }).apiKeyEnv === 'string'
      && (existingProfile as { apiKeyEnv: string }).apiKeyEnv.trim().length > 0
      ? (existingProfile as { apiKeyEnv: string }).apiKeyEnv.trim()
      : undefined
    const keyRef = existingRef ?? selected.apiKeyEnv ?? deriveKeyRef(selected.provider)

    const ops: SettingsPathOpView[] = []
    if (targetNs === PI_AI_ADAPTER_NS && nsView !== undefined) {
      if (trimmedKey.length > 0 && existingRef === undefined) {
        ops.push({ op: 'set', path: [...targetPath, 'apiKeyEnv'], value: keyRef })
      }
      if (selected.showBaseUrl) {
        ops.push({ op: 'set', path: [...targetPath, 'baseURL'], value: trimmedUrl })
      }
      if (selected.api !== undefined && (typeof existingProfile !== 'object' || existingProfile === null || typeof (existingProfile as { api?: unknown }).api !== 'string')) {
        ops.push({ op: 'set', path: [...targetPath, 'api'], value: selected.api })
      }
      if (trimmedModel.length > 0) {
        ops.push({ op: 'set', path: [...targetPath, 'models'], value: [{ id: trimmedModel }] as JsonValue })
      }
    } else if (selected.showBaseUrl && nsView !== undefined) {
      ops.push({ op: 'set', path: [...targetPath, 'baseURL'], value: trimmedUrl })
    }

    const targetKey = `${targetNs}|${targetPath.join('.')}|${trimmedUrl}|${trimmedModel}|${keyRef}|${trimmedKey.length > 0 ? '1' : '0'}`
    if (ops.length > 0 && committedTarget !== targetKey) {
      const written = await operations.writeSettings(targetNs, ops, nsView?.revision)
      if (written.kind !== 'written') {
        setStatus('draft')
        setError(written.kind === 'conflict' ? t('conflict') : written.message)
        return
      }
      setCommittedTarget(targetKey)
    }

    if (trimmedKey.length > 0) {
      const stored = await operations.storeCredential(keyRef, trimmedKey)
      if (stored !== undefined) {
        setStatus('draft')
        setError(stored)
        return
      }
    }

    setCommittedTarget(null)
    setApiKey('')
    setStatus('saved')
    await controller.load()
    complete()
  }, [
    committedTarget, complete, controller, operations, schema, selected, state.namespaces, state.rows,
    status, t, trimmedKey, trimmedModel, trimmedUrl,
  ])

  if (!automatic && !explicit) return null
  if (readiness.kind === 'loading' || readiness.kind === 'adapter-absent' || readiness.kind === 'unavailable') {
    return null
  }
  if (readiness.kind === 'provider-ready' && !explicit) return null

  return (
    <OnboardingModal title={t('onboardingTitle')}>
      <p className={styles.description}>{t('onboardingDescription')}</p>
      <form className={styles.form} noValidate onSubmit={(event) => { void handleSubmit(event) }} aria-busy={status === 'saving'}>
        <div className={styles.providerGrid} role="radiogroup" aria-label={t('onboardingProviderLabel')}>
          {ONBOARDING_PROVIDERS.map((option, index) => {
            const active = option.id === selected.id
            return (
              <button
                key={option.id}
                id={`onboarding-provider-${option.id}`}
                type="button"
                role="radio"
                aria-checked={active}
                tabIndex={active ? 0 : -1}
                disabled={status === 'saving'}
                className={active ? `${styles.providerChip} ${styles.providerChipActive}` : styles.providerChip}
                onClick={() => { selectProvider(option) }}
                onKeyDown={(event) => { onProviderKeyDown(event, index) }}
              >
                {t(option.labelKey)}
              </button>
            )
          })}
        </div>
        <div className={styles.fields}>
          {selected.showBaseUrl && (
            <label className={styles.field}>
              <span className={styles.fieldLabel}>{t('baseUrl')}</span>
              <input
                ref={urlInputRef}
                className={styles.input}
                type="url"
                autoComplete="off"
                spellCheck={false}
                placeholder={t('onboardingBaseUrlPlaceholder')}
                value={baseUrl}
                disabled={status === 'saving'}
                onChange={(event) => { setBaseUrl(event.target.value); setError('') }}
              />
            </label>
          )}
          {selected.showModel && (
            <label className={styles.field}>
              <span className={styles.fieldLabel}>{t('modelId')}</span>
              <input
                ref={modelInputRef}
                className={styles.input}
                type="text"
                autoComplete="off"
                spellCheck={false}
                placeholder={selected.needsModel ? t('onboardingModelPlaceholder') : t('onboardingModelOptionalPlaceholder')}
                value={modelId}
                disabled={status === 'saving'}
                onChange={(event) => { setModelId(event.target.value); setError('') }}
              />
            </label>
          )}
          <label className={styles.field}>
            <span className={styles.fieldLabel}>
              {selected.keyRequired ? t('keyInput') : t('onboardingKeyOptionalLabel')}
            </span>
            <input
              ref={keyInputRef}
              className={styles.input}
              type="password"
              autoComplete="new-password"
              spellCheck={false}
              required={selected.keyRequired}
              aria-invalid={error !== ''}
              placeholder={selected.keyRequired ? t('keyPlaceholder') : t('onboardingKeyOptionalPlaceholder')}
              value={apiKey}
              disabled={status === 'saving'}
              onChange={(event) => { setApiKey(event.target.value); setError('') }}
            />
          </label>
          {selected.id === 'ollama' && <p className={styles.hint}>{t('onboardingOllamaHint')}</p>}
          {status === 'saved' && <p className={styles.saved} role="status">{t('onboardingSaved')}</p>}
          {error !== '' && <p className={styles.error} role="alert">{error}</p>}
        </div>
        <div className={styles.actions}>
          <Button variant="outline" disabled={status === 'saving'} onClick={complete}>{t('onboardingLater')}</Button>
          <Button variant="primary" type="submit" disabled={!canSubmit}>
            {status === 'saving' ? t('onboardingSaving') : t('onboardingStartChatting')}
          </Button>
        </div>
      </form>
      <div className={styles.alternateProvider}>
        <Button variant="outline" size="sm" onClick={openModelsSettings}>
          {t('onboardingOpenModels')}
        </Button>
      </div>
    </OnboardingModal>
  )
}

/** Backward-compatible component alias for existing imports. */
export const DeepSeekOnboardingDialog = ProviderOnboardingDialog
