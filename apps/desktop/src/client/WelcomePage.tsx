/** Desktop welcome presentation: single-step 30-second equal-parity provider setup. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { KeyboardEvent, SyntheticEvent } from 'react'
import { Toast } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Toast.tsx'
import { StateDot } from '@deepseek-ai/dsh-client-ui-primitives/src/client/StateDot.tsx'
import type { AccountView } from '@deepseek-ai/dsh-deepseek-account/types'
import type { DesktopMessages } from '../locale-en-zh.ts'
import type { WelcomeApi, WelcomeNotice, WelcomeProviderSavePayload, WelcomeSaveResult } from '../welcome-api.ts'

type Page = 'setup' | 'account'
type SetupStatus = 'draft' | 'saving' | 'saved' | 'unavailable'

type ProviderOption = {
  readonly id: 'deepseek' | 'openai' | 'anthropic' | 'gemini' | 'bailian' | 'zhipu' | 'ollama' | 'custom'
  readonly provider: string
  readonly labelKey: keyof DesktopMessages
  readonly defaultBaseUrl: string
  readonly keyRequired: boolean
  readonly showBaseUrl: boolean
  readonly showModel: boolean
  readonly needsModel: boolean
}

const PROVIDER_OPTIONS: readonly ProviderOption[] = [
  { id: 'deepseek', provider: 'deepseek-official', labelKey: 'welcomeProviderDeepseek', defaultBaseUrl: 'https://api.deepseek.com/anthropic', keyRequired: true, showBaseUrl: false, showModel: false, needsModel: false },
  { id: 'openai', provider: 'openai', labelKey: 'welcomeProviderOpenai', defaultBaseUrl: 'https://api.openai.com/v1', keyRequired: true, showBaseUrl: false, showModel: false, needsModel: false },
  { id: 'anthropic', provider: 'anthropic', labelKey: 'welcomeProviderAnthropic', defaultBaseUrl: 'https://api.anthropic.com', keyRequired: true, showBaseUrl: false, showModel: false, needsModel: false },
  { id: 'gemini', provider: 'google', labelKey: 'welcomeProviderGemini', defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta', keyRequired: true, showBaseUrl: false, showModel: false, needsModel: false },
  { id: 'bailian', provider: 'aliyun-bailian', labelKey: 'welcomeProviderBailian', defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', keyRequired: true, showBaseUrl: false, showModel: false, needsModel: false },
  { id: 'zhipu', provider: 'zai-coding-cn', labelKey: 'welcomeProviderZhipu', defaultBaseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4', keyRequired: true, showBaseUrl: false, showModel: false, needsModel: false },
  { id: 'ollama', provider: 'ollama', labelKey: 'welcomeProviderOllama', defaultBaseUrl: 'http://127.0.0.1:11434/v1', keyRequired: false, showBaseUrl: true, showModel: true, needsModel: false },
  { id: 'custom', provider: 'custom', labelKey: 'welcomeProviderCustom', defaultBaseUrl: '', keyRequired: false, showBaseUrl: true, showModel: true, needsModel: true },
]

/** Welcome preload contract with optional structured multi-provider persistence. */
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
 * @returns welcome pages with fixed bottom actions.
 */
export function Welcome({ api }: { api: ExtendedWelcomeApi }) {
  const { messages: m } = api
  const [notice, setNotice] = useState<WelcomeNotice>()
  const [page, setPage] = useState<Page>('setup')
  const pageRef = useRef<Page>('setup')
  const visiblePage = useRef<Page>('setup')
  const [attempt, setAttempt] = useState<AccountView['attempt']>(null)
  const attemptRef = useRef<AccountView['attempt']>(null)
  const [starting, setStarting] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [copyFeedback, setCopyFeedback] = useState<{ status: 'idle' | 'busy' | 'copied' | 'failed' }>({ status: 'idle' })
  const copyState = copyFeedback.status
  const [selectedId, setSelectedId] = useState<ProviderOption['id']>('deepseek')
  const [draft, setDraft] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [modelId, setModelId] = useState('')
  const [status, setStatus] = useState<SetupStatus>('draft')
  const [error, setError] = useState('')
  const busyRef = useRef(false)
  const mounted = useRef(true)
  const revision = useRef(0)
  const keyInput = useRef<HTMLInputElement>(null)
  const urlInput = useRef<HTMLInputElement>(null)
  const modelInput = useRef<HTMLInputElement>(null)

  const selected = PROVIDER_OPTIONS.find(item => item.id === selectedId) ?? PROVIDER_OPTIONS[0]
  if (selected === undefined) throw new Error('missing welcome provider preset')
  const bridgeUnavailable = api.saveProvider === undefined && selected.id !== 'deepseek'
  const busy = status === 'saving'

  function navigate(next: Page) {
    pageRef.current = next
    setPage(next)
  }

  function showAccount(state: AccountView) {
    if (pageRef.current === 'setup' && (state.attempt === null || state.attempt.phase === 'cancelled')) return
    attemptRef.current = state.attempt
    setAttempt(state.attempt)
    setStarting(false)
    setCopyFeedback({ status: 'idle' })
    navigate(state.attempt === null || state.attempt.phase === 'cancelled' ? 'setup' : 'account')
  }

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
    const stop = api.onAccountState((state) => {
      revision.current++
      takeNotice()
      showAccount(state)
    })
    return () => { mounted.current = false; stop() }
  }, [api, m.welcomeTitle])

  useEffect(() => {
    if (page === 'setup' && visiblePage.current !== 'setup') void api.analytics?.('auth_page_view', {})
    visiblePage.current = page
  }, [page, api])

  useEffect(() => {
    if (copyState !== 'copied' && copyState !== 'failed') return
    const timer = setTimeout(() => { setCopyFeedback({ status: 'idle' }) }, 2000)
    return () => { clearTimeout(timer) }
  }, [copyFeedback])

  function selectProvider(option: ProviderOption) {
    if (busyRef.current) return
    setSelectedId(option.id)
    setBaseUrl(option.defaultBaseUrl)
    setModelId('')
    setError('')
    setStatus(api.saveProvider === undefined && option.id !== 'deepseek' ? 'unavailable' : 'draft')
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
    void api.analytics?.('api_key_save_click', {})
    if (bridgeUnavailable) {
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
      const result = api.saveProvider !== undefined
        ? await api.saveProvider({
          provider: selected.provider,
          ...(trimmedKey.length > 0 ? { apiKey: trimmedKey } : {}),
          ...(selected.showBaseUrl ? { baseUrl: trimmedUrl } : {}),
          ...(trimmedModel.length > 0 ? { model: trimmedModel } : {}),
        })
        : await api.saveApiKey(trimmedKey)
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
        setStatus('draft')
      }
    } catch {
      if (mounted.current) {
        setStatus('draft')
        setError(m.welcomeContinueFailed)
      }
    } finally {
      busyRef.current = false
    }
  }

  async function start() {
    navigate('account')
    setStarting(true)
    setAttempt(null)
    attemptRef.current = null
    const current = ++revision.current
    try {
      const state = await api.startSignIn()
      if (mounted.current && revision.current === current) showAccount(state)
    } catch {
      if (mounted.current && revision.current === current) setStarting(false)
    }
  }

  async function cancel() {
    if (cancelling || attemptRef.current === null) return
    setCancelling(true)
    const current = ++revision.current
    let state: AccountView | undefined
    try {
      state = await api.cancelSignIn(attemptRef.current.id)
    } catch (cancelFailed: unknown) {
      console.warn('desktop welcome: failed to cancel sign-in attempt', cancelFailed)
    } finally {
      if (mounted.current) setCancelling(false)
    }
    if (state !== undefined && mounted.current && revision.current === current) showAccount(state)
  }

  async function copyLink() {
    const current = attemptRef.current
    if (current?.phase !== 'waiting-browser' || copyState === 'busy' || copyState === 'copied') return
    setCopyFeedback({ status: 'busy' })
    try {
      await api.copySignInLink(current.id)
      if (mounted.current && attemptRef.current === current) setCopyFeedback({ status: 'copied' })
    } catch {
      if (mounted.current && attemptRef.current === current) setCopyFeedback({ status: 'failed' })
    }
  }

  const phase = starting ? 'initializing' : attempt?.phase ?? 'failed'
  const waiting = phase === 'waiting-browser'
  const failed = phase === 'expired' || phase === 'failed'
  const showKeyHint = selected.id === 'ollama'
  const hasError = error.length > 0
  const keyDescribedBy = [
    'key-description',
    ...(showKeyHint ? ['key-hint'] : []),
    ...(hasError ? ['key-error'] : []),
  ].join(' ')
  const title = phase === 'initializing' ? m.welcomeAuthStarting
    : waiting ? m.welcomeAuthWaiting : phase === 'expired' ? m.welcomeAuthExpired
      : phase === 'failed' ? m.welcomeAuthFailed : m.welcomeAuthExchanging
  const heading = page === 'setup' ? 'key-title' : 'auth-status'
  const dismissNotice = useCallback((): void => { setNotice(undefined) }, [])

  return <>
    {notice !== undefined && <Toast text={notice === 'session-expired' ? m.welcomeSessionExpired : m.welcomeCredentialsReset} onDone={dismissNotice} />}
    <div className="titlebar" aria-hidden="true" />
    <main className="welcome" aria-labelledby={heading}>
      <img className="brand" src="assets/welcome-brand.svg" alt={m.welcomeBrand} width="472" height="40" />
      <form id="key-form" className="key-form" hidden={page !== 'setup'} noValidate onSubmit={(event) => { void saveProviderConfig(event) }} aria-busy={busy}>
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
      <section id="auth-page" className={`key-heading ${waiting ? 'auth-waiting' : phase === 'expired' ? 'auth-expired' : ''}`}
        hidden={page !== 'account'} aria-live="polite">
        <h1 id="auth-status">{title}</h1>
        <p id="auth-description" hidden={!waiting && phase !== 'expired'}>{waiting ? m.welcomeAuthWaitingDescription : m.welcomeAuthExpiredDescription}</p>
        <button id="auth-copy" className="copy-link" type="button" hidden={!waiting} disabled={!waiting || copyState === 'busy' || copyState === 'copied'} onClick={() => { void copyLink() }}>
          {copyState === 'copied' ? m.welcomeAuthCopied : copyState === 'failed' ? m.welcomeAuthCopyFailed : m.welcomeAuthCopyLink}
        </button>
      </section>
      <div id="auth-actions" className="actions" hidden={page !== 'account'}>
        <button id="auth-loading" className="primary" type="button" hidden={failed} disabled aria-label={m.welcomeAuthExchanging}>
          <StateDot state="ongoing" size={16} className="welcome-loading" />
        </button>
        <button id="auth-retry" className="primary" type="button" hidden={!failed} onClick={() => { void api.analytics?.('auth_page_click', { button_name: 'sign_in' }); void start() }}>{m.welcomeAuthRetry}</button>
        <button id="auth-api-key" className="secondary" type="button" hidden={!failed} onClick={() => { void api.analytics?.('auth_page_click', { button_name: 'api-key' }); navigate('setup') }}>{m.welcomeApiKey}</button>
        <button id="auth-cancel" className="secondary" type="button" hidden={failed}
          disabled={cancelling || phase === 'committing' || phase === 'succeeded' || (phase === 'initializing' && !attempt?.id)}
          onClick={() => { void cancel() }}>{m.welcomeAuthCancel}</button>
      </div>
      <div id="key-actions" className="actions" hidden={page !== 'setup'}>
        <button id="save-key" className="primary" type="submit" form="key-form" disabled={!canSubmit}>{m.welcomeKeySave}</button>
        <button id="skip-key" className="secondary" type="button" disabled={busy} onClick={() => { void skip() }}>{m.welcomeKeyLater}</button>
      </div>
    </main>
  </>
}
