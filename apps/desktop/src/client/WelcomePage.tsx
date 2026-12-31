/** Desktop welcome presentation: single-step 30-second equal-parity provider setup. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { KeyboardEvent, SyntheticEvent } from 'react'
import { Toast } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Toast.tsx'
import type { DesktopMessages } from '../locale-en-zh.ts'
import type { WelcomeApi, WelcomeNotice, WelcomeProviderSavePayload, WelcomeSaveResult } from '../welcome-api.ts'

type SetupStatus = 'draft' | 'saving' | 'saved' | 'unavailable'

type ProviderOption = {
  readonly id: 'anthropic' | 'bailian' | 'deepseek' | 'gemini' | 'openai' | 'zhipu' | 'ollama' | 'custom'
  readonly provider: string
  readonly labelKey: keyof DesktopMessages
  readonly defaultBaseUrl: string
  readonly keyRequired: boolean
  readonly showBaseUrl: boolean
  readonly showModel: boolean
  readonly needsModel: boolean
}

const PROVIDER_OPTIONS: readonly ProviderOption[] = [
  { id: 'anthropic', provider: 'anthropic', labelKey: 'welcomeProviderAnthropic', defaultBaseUrl: 'https://api.anthropic.com', keyRequired: true, showBaseUrl: false, showModel: false, needsModel: false },
  { id: 'bailian', provider: 'aliyun-bailian', labelKey: 'welcomeProviderBailian', defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', keyRequired: true, showBaseUrl: false, showModel: false, needsModel: false },
  { id: 'deepseek', provider: 'deepseek-official', labelKey: 'welcomeProviderDeepseek', defaultBaseUrl: 'https://api.deepseek.com/anthropic', keyRequired: true, showBaseUrl: false, showModel: false, needsModel: false },
  { id: 'gemini', provider: 'google', labelKey: 'welcomeProviderGemini', defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta', keyRequired: true, showBaseUrl: false, showModel: false, needsModel: false },
  { id: 'openai', provider: 'openai', labelKey: 'welcomeProviderOpenai', defaultBaseUrl: 'https://api.openai.com/v1', keyRequired: true, showBaseUrl: false, showModel: false, needsModel: false },
  { id: 'zhipu', provider: 'zai-coding-cn', labelKey: 'welcomeProviderZhipu', defaultBaseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4', keyRequired: true, showBaseUrl: false, showModel: false, needsModel: false },
  { id: 'ollama', provider: 'ollama', labelKey: 'welcomeProviderOllama', defaultBaseUrl: 'http://127.0.0.1:11434/v1', keyRequired: false, showBaseUrl: true, showModel: true, needsModel: false },
  { id: 'custom', provider: 'custom', labelKey: 'welcomeProviderCustom', defaultBaseUrl: '', keyRequired: false, showBaseUrl: true, showModel: true, needsModel: true },
]

/** Welcome preload contract with structured multi-provider persistence. */
export type ExtendedWelcomeApi = WelcomeApi & {
  saveProvider?: (input: WelcomeProviderSavePayload) => Promise<WelcomeSaveResult>
}

function validKey(value: string): boolean {
  if (!/^[\x21-\x7e]+$/.test(value) || /^[A-Z][A-Z0-9_]*=[^=]/.test(value)) return false
  const first = value[0]
  return !((first === '"' || first === "'" || first === '`') && value.at(-1) === first)
}

function validHttpUrl(value: string): boolean {
  try {
    const protocol = new URL(value).protocol
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Render the standalone single-step welcome flow across eight equal-parity providers.
 * @param props.api - isolated preload API; no account credentials reach the renderer.
 * @returns single-step provider setup form with fixed bottom actions.
 */
export function Welcome({ api }: { api: ExtendedWelcomeApi }) {
  const { messages: m } = api
  const bridgeUnavailable = api.saveProvider === undefined
  const [notice, setNotice] = useState<WelcomeNotice>()
  const [selectedId, setSelectedId] = useState<ProviderOption['id']>('anthropic')
  const [draft, setDraft] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [modelId, setModelId] = useState('')
  const [status, setStatus] = useState<SetupStatus>(bridgeUnavailable ? 'unavailable' : 'draft')
  const [error, setError] = useState('')
  const busyRef = useRef(false)
  const mounted = useRef(true)
  const keyInput = useRef<HTMLInputElement>(null)
  const urlInput = useRef<HTMLInputElement>(null)
  const modelInput = useRef<HTMLInputElement>(null)

  const selected = PROVIDER_OPTIONS.find(item => item.id === selectedId) ?? PROVIDER_OPTIONS[0]
  if (selected === undefined) throw new Error('missing welcome provider preset')
  const busy = status === 'saving'

  useEffect(() => {
    mounted.current = true
    document.documentElement.lang = api.id
    document.title = m.welcomeTitle
    const takeNotice = (): void => {
      void api.takeNotice().then((pending) => {
        if (mounted.current && pending !== undefined) setNotice(pending)
      }).catch((closedChannel: unknown) => {
        console.warn('desktop welcome: failed to read notice', closedChannel)
      })
    }
    takeNotice()
    const stop = api.onAccountState(() => {
      takeNotice()
    })
    return () => { mounted.current = false; stop() }
  }, [api, m.welcomeTitle])

  function selectProvider(option: ProviderOption) {
    if (busyRef.current) return
    setSelectedId(option.id)
    setDraft('')
    setBaseUrl(option.defaultBaseUrl)
    setModelId('')
    setError('')
    setStatus(bridgeUnavailable ? 'unavailable' : 'draft')
  }

  function onProviderKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const delta = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1
      : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0
    if (delta === 0) return
    event.preventDefault()
    const next = PROVIDER_OPTIONS[(index + delta + PROVIDER_OPTIONS.length) % PROVIDER_OPTIONS.length]
    if (next === undefined) return
    selectProvider(next)
    document.getElementById(`provider-${next.id}`)?.focus()
  }

  const trimmedKey = draft.trim()
  const trimmedUrl = baseUrl.trim()
  const trimmedModel = modelId.trim()
  const canSubmit = !busy
    && !bridgeUnavailable
    && (!selected.keyRequired || trimmedKey.length > 0)
    && (!selected.showBaseUrl || trimmedUrl.length > 0)
    && (!selected.needsModel || trimmedModel.length > 0)

  async function saveProviderConfig(event: SyntheticEvent) {
    event.preventDefault()
    if (busyRef.current || selected === undefined) return
    if (api.saveProvider === undefined) {
      setStatus('unavailable')
      setError(m.welcomeProviderBridgeUnavailable)
      return
    }
    if (selected.showBaseUrl && !validHttpUrl(trimmedUrl)) {
      setError(m.welcomeBaseUrlInvalid)
      urlInput.current?.focus()
      return
    }
    if (selected.needsModel && trimmedModel.length === 0) {
      setError(m.welcomeModelRequired)
      modelInput.current?.focus()
      return
    }
    if ((selected.keyRequired || trimmedKey.length > 0) && !validKey(trimmedKey)) {
      setError(trimmedKey === '' ? m.welcomeKeyBlank : m.welcomeKeyInvalid)
      keyInput.current?.focus()
      return
    }
    busyRef.current = true
    setStatus('saving')
    setError('')
    try {
      const result = await api.saveProvider({
        provider: selected.provider,
        ...(trimmedKey.length > 0 ? { apiKey: trimmedKey } : {}),
        ...(selected.showBaseUrl ? { baseUrl: trimmedUrl } : {}),
        ...(trimmedModel.length > 0 ? { model: trimmedModel } : {}),
      })
      if (!mounted.current) return
      if (result.ok) {
        setDraft('')
        setStatus('saved')
      } else {
        setStatus('draft')
        setError(m.welcomeKeyFailed)
      }
    } catch {
      if (mounted.current) {
        setStatus('draft')
        setError(m.welcomeKeyFailed)
      }
    } finally {
      busyRef.current = false
    }
  }

  async function skip() {
    if (busyRef.current) return
    busyRef.current = true
    setStatus('saving')
    try {
      await api.skip()
      if (mounted.current) {
        setDraft('')
        setStatus(bridgeUnavailable ? 'unavailable' : 'draft')
      }
    } catch {
      if (mounted.current) {
        setStatus(bridgeUnavailable ? 'unavailable' : 'draft')
        setError(m.welcomeContinueFailed)
      }
    } finally {
      busyRef.current = false
    }
  }

  const showKeyHint = selected.id === 'ollama'
  const hasError = error.length > 0
  const keyDescribedBy = [
    'key-description',
    ...(showKeyHint ? ['key-hint'] : []),
    ...(hasError ? ['key-error'] : []),
  ].join(' ')
  const dismissNotice = useCallback((): void => { setNotice(undefined) }, [])

  return <>
    {notice !== undefined && <Toast text={notice === 'session-expired' ? m.welcomeSessionExpired : m.welcomeCredentialsReset} onDone={dismissNotice} />}
    <div className="titlebar" aria-hidden="true" />
    <main className="welcome" aria-labelledby="key-title">
      <img className="brand" src="assets/welcome-brand.svg" alt={m.welcomeBrand} width="472" height="40" />
      <form id="key-form" className="key-form" noValidate onSubmit={(event) => { void saveProviderConfig(event) }} aria-busy={busy}>
        <header className="key-heading">
          <h1 id="key-title">{m.welcomeKeyTitle}</h1>
          <p id="key-description">{m.welcomeKeyDescription}</p>
        </header>
        <div className="provider-grid" role="radiogroup" aria-label={m.welcomeProviderLabel}>
          {PROVIDER_OPTIONS.map((option, index) => {
            const active = option.id === selected.id
            return (
              <button
                key={option.id}
                id={`provider-${option.id}`}
                type="button"
                role="radio"
                aria-checked={active}
                tabIndex={active ? 0 : -1}
                disabled={busy}
                className={active ? 'provider-chip provider-chip-active' : 'provider-chip'}
                onClick={() => { selectProvider(option) }}
                onKeyDown={(event) => { onProviderKeyDown(event, index) }}
              >
                {m[option.labelKey]}
              </button>
            )
          })}
        </div>
        <div className="key-fields">
          {selected.showBaseUrl && (
            <div className="key-field">
              <label className="field-label" htmlFor="base-url-input">{m.welcomeBaseUrlLabel}</label>
              <input
                ref={urlInput}
                id="base-url-input"
                type="url"
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                placeholder={m.welcomeBaseUrlPlaceholder}
                value={baseUrl}
                disabled={busy}
                onChange={(event) => { setBaseUrl(event.target.value); setError(''); setStatus(bridgeUnavailable ? 'unavailable' : 'draft') }}
              />
            </div>
          )}
          {selected.showModel && (
            <div className="key-field">
              <label className="field-label" htmlFor="model-input">{m.welcomeModelLabel}</label>
              <input
                ref={modelInput}
                id="model-input"
                type="text"
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                placeholder={selected.needsModel ? m.welcomeModelPlaceholder : m.welcomeModelOptionalPlaceholder}
                value={modelId}
                disabled={busy}
                onChange={(event) => { setModelId(event.target.value); setError(''); setStatus(bridgeUnavailable ? 'unavailable' : 'draft') }}
              />
            </div>
          )}
          <div className="key-field">
            <label className="field-label" htmlFor="key-input">
              {selected.keyRequired ? m.welcomeKeyLabel : m.welcomeKeyOptionalLabel}
            </label>
            <input
              ref={keyInput}
              id="key-input"
              type="password"
              autoComplete="new-password"
              autoCapitalize="off"
              spellCheck={false}
              required={selected.keyRequired}
              aria-describedby={keyDescribedBy}
              aria-invalid={hasError}
              placeholder={selected.keyRequired ? m.welcomeKeyPlaceholder : m.welcomeKeyOptionalPlaceholder}
              value={draft}
              disabled={busy}
              onChange={(event) => { setDraft(event.target.value); setError(''); setStatus(bridgeUnavailable ? 'unavailable' : 'draft') }}
            />
            {showKeyHint && <p id="key-hint" className="field-hint">{m.welcomeKeyOptionalHint}</p>}
            {bridgeUnavailable && !hasError && (
              <p id="key-unavailable" className="field-hint field-unavailable" role="status">
                {m.welcomeProviderBridgeUnavailable}
              </p>
            )}
            {status === 'saved' && <p id="key-saved" className="field-saved" role="status">{m.welcomeKeySaved}</p>}
            <p id="key-error" className="key-error" role="alert" hidden={!hasError}>{error}</p>
          </div>
        </div>
      </form>
      <div id="key-actions" className="actions">
        <button id="save-key" className="primary" type="submit" form="key-form" disabled={!canSubmit}>{m.welcomeKeySave}</button>
        <button id="skip-key" className="secondary" type="button" disabled={busy} onClick={() => { void skip() }}>{m.welcomeKeyLater}</button>
      </div>
    </main>
  </>
}
