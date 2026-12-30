import type { ProductEvent } from '@deepseek-ai/dsh-client-product-analytics/types'
/** Native welcome operations using the shared Web authentication and RPC APIs. */

import { randomUUID } from 'node:crypto'
import { desktopAccountBackend, type DesktopAccountBackend } from './account-backend.ts'

/** Metadata needed before the native entry or workspace becomes visible. */
export interface WelcomeState {
  readonly loggedIn: boolean
  readonly hasApiKey: boolean
  readonly writable: boolean
  readonly localePreference: string | null
  /** Effective Host theme preference; absent or invalid optional theme settings use system appearance. */
  readonly themePreference: 'light' | 'dark' | 'system'
}

/** Equal-parity model provider presets presented during the 30-second first-run setup. */
export interface WelcomeProviderPreset {
  readonly id: string
  readonly provider: string
  readonly settingsNs: string
  readonly settingsPath: readonly string[]
  readonly apiKeyEnv?: string
  readonly defaultBaseUrl: string
  readonly api?: string
  readonly keyRequired: boolean
  readonly needsBaseUrl: boolean
  readonly needsModel: boolean
  readonly label: { readonly en: string; readonly zh: string }
}

/**
 * Eight first-class, equal-parity provider options supported at desktop first run.
 * Local Ollama allows direct keyless entry via base URL; custom accepts any OpenAI-compatible endpoint.
 */
export const DESKTOP_WELCOME_PROVIDERS: readonly WelcomeProviderPreset[] = Object.freeze([
  {
    id: 'deepseek',
    provider: 'deepseek-official',
    settingsNs: 'llm-deepseek',
    settingsPath: [],
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    defaultBaseUrl: 'https://api.deepseek.com/anthropic',
    keyRequired: true,
    needsBaseUrl: false,
    needsModel: false,
    label: { en: 'DeepSeek', zh: 'DeepSeek' },
  },
  {
    id: 'openai',
    provider: 'openai',
    settingsNs: 'llm-pi-ai',
    settingsPath: ['providers', 'openai'],
    apiKeyEnv: 'OPENAI_API_KEY',
    defaultBaseUrl: 'https://api.openai.com/v1',
    keyRequired: true,
    needsBaseUrl: false,
    needsModel: false,
    label: { en: 'OpenAI', zh: 'OpenAI' },
  },
  {
    id: 'anthropic',
    provider: 'anthropic',
    settingsNs: 'llm-pi-ai',
    settingsPath: ['providers', 'anthropic'],
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    defaultBaseUrl: 'https://api.anthropic.com',
    keyRequired: true,
    needsBaseUrl: false,
    needsModel: false,
    label: { en: 'Anthropic', zh: 'Anthropic' },
  },
  {
    id: 'gemini',
    provider: 'google',
    settingsNs: 'llm-pi-ai',
    settingsPath: ['providers', 'google'],
    apiKeyEnv: 'GEMINI_API_KEY',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    keyRequired: true,
    needsBaseUrl: false,
    needsModel: false,
    label: { en: 'Gemini', zh: 'Gemini' },
  },
  {
    id: 'bailian',
    provider: 'aliyun-bailian',
    settingsNs: 'llm-pi-ai',
    settingsPath: ['providers', 'aliyun-bailian'],
    apiKeyEnv: 'DASHSCOPE_API_KEY',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    api: 'openai-completions',
    keyRequired: true,
    needsBaseUrl: false,
    needsModel: false,
    label: { en: 'Alibaba Bailian', zh: '阿里云百炼' },
  },
  {
    id: 'zhipu',
    provider: 'zai-coding-cn',
    settingsNs: 'llm-pi-ai',
    settingsPath: ['providers', 'zai-coding-cn'],
    apiKeyEnv: 'ZAI_CODING_CN_API_KEY',
    defaultBaseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
    keyRequired: true,
    needsBaseUrl: false,
    needsModel: false,
    label: { en: 'Zhipu GLM', zh: '智谱 GLM' },
  },
  {
    id: 'ollama',
    provider: 'ollama',
    settingsNs: 'llm-pi-ai',
    settingsPath: ['providers', 'ollama'],
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    api: 'openai-completions',
    keyRequired: false,
    needsBaseUrl: true,
    needsModel: false,
    label: { en: 'Ollama (Local)', zh: '本地 Ollama' },
  },
  {
    id: 'custom',
    provider: 'custom',
    settingsNs: 'llm-pi-ai',
    settingsPath: ['providers', 'custom'],
    apiKeyEnv: 'CUSTOM_API_KEY',
    defaultBaseUrl: '',
    api: 'openai-completions',
    keyRequired: false,
    needsBaseUrl: true,
    needsModel: true,
    label: { en: 'Custom OpenAI-Compatible', zh: '自定义 OpenAI 兼容' },
  },
])

/** Structured provider configuration submitted during first-run setup. */
export interface WelcomeProviderSaveInput {
  readonly provider: string
  readonly apiKey?: string
  readonly baseUrl?: string
  readonly model?: string
  readonly apiKeyEnv?: string
  readonly api?: string
}

/** Safe non-sensitive failure code returned by desktop welcome persistence operations. */
export type WelcomeSaveErrorCode =
  | 'credentials_write_failed'
  | 'settings_write_failed'
  | 'http_error'
  | 'rpc_error'
  | 'request_failed'

/** Safe outcome of a welcome save request without credential values or raw Host diagnostics. */
export interface WelcomeSaveOutcome {
  readonly ok: boolean
  readonly errorCode?: WelcomeSaveErrorCode
}

/** Narrow operations available to the native welcome flow. */
export interface DesktopWelcomeBackend {
  /** @returns the current Host policy; every read observes live configuration. */
  analyticsEnabled(): Promise<boolean>
  readonly account: DesktopAccountBackend
  /** @param event - desktop-owned fields. @returns after local Host intake. */
  report(event: ProductEvent): Promise<void>
  /** @returns Configured-key presence and the shared language and theme preferences, without credential values. */
  read(): Promise<WelcomeState>
  /** @returns The saved UI language without account or provider requests. */
  readLocalePreference(): Promise<string | null>
  /**
   * Persist either a legacy single-key entry for the first writable configured provider
   * or a full provider configuration across any of the eight equal-parity providers.
   * @param input - API key string or structured provider setup payload.
   * @returns A safe write outcome with an optional non-sensitive error code.
   */
  save(input: string | WelcomeProviderSaveInput): Promise<WelcomeSaveOutcome>
  /**
   * Persist a structured provider configuration (API key, base URL, and optional model).
   * @param input - User-selected provider settings.
   * @returns A safe write outcome with an optional non-sensitive error code.
   */
  saveProvider(input: WelcomeProviderSaveInput): Promise<WelcomeSaveOutcome>
}

const VALID_KEY_PATTERN = /^[\x21-\x7e]+$/
const VALID_API_KEY_ENV_PATTERN = /^[A-Z][A-Z0-9_]{0,127}$/
const ENV_ASSIGNMENT_PATTERN = /^[A-Z][A-Z0-9_]*=[^=]/
const VALID_ROUTE_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
const SAFE_ERROR_NAME_PATTERN = /^(?:Error|DOMException|[A-Za-z][A-Za-z0-9_]{0,58}Error)$/

type SaveStage = 'describe' | 'credentials_set' | 'settings_mutate'

class WelcomeRpcError extends Error {
  readonly errorCode: 'http_error' | 'rpc_error'
  readonly status?: number

  constructor(message: string, errorCode: 'http_error' | 'rpc_error', status?: number) {
    super(message)
    this.name = 'WelcomeRpcError'
    this.errorCode = errorCode
    if (status !== undefined) this.status = status
  }
}

function reportSaveFailure(
  operation: 'saveLegacyKey' | 'saveProvider',
  error: unknown,
  stage: SaveStage,
): WelcomeSaveOutcome {
  let errorCode: WelcomeSaveErrorCode = 'request_failed'
  if (stage === 'credentials_set') errorCode = 'credentials_write_failed'
  else if (stage === 'settings_mutate') errorCode = 'settings_write_failed'
  else if (error instanceof WelcomeRpcError) errorCode = error.errorCode
  const rawName = error instanceof Error ? error.name : undefined
  let errorName: string = typeof error
  if (rawName !== undefined) {
    errorName = SAFE_ERROR_NAME_PATTERN.test(rawName) ? rawName : 'Error'
  }
  const rawStatus = error instanceof WelcomeRpcError ? error.status : undefined
  const status = typeof rawStatus === 'number' && Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599
    ? rawStatus
    : undefined
  const details = status === undefined
    ? { operation, stage, errorName, errorCode }
    : { operation, stage, errorName, errorCode, status }
  console.warn('desktop welcome: save failed', details)
  return { ok: false, errorCode }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validApiKey(value: string): boolean {
  if (!VALID_KEY_PATTERN.test(value) || ENV_ASSIGNMENT_PATTERN.test(value)) return false
  const first = value[0]
  if ((first === '"' || first === "'" || first === '`') && value.at(-1) === first) return false
  return true
}

function validHttpUrl(value: string): boolean {
  try {
    const protocol = new URL(value).protocol
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

function readPath(root: unknown, path: readonly unknown[]): unknown {
  let value: unknown = root
  for (const key of path) {
    if (typeof key !== 'string') return undefined
    value = record(value) ? value[key] : undefined
  }
  return value
}

function deriveKeyRef(provider: string): string {
  return `${provider.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`
}

function findPreset(provider: string): WelcomeProviderPreset | undefined {
  return DESKTOP_WELCOME_PROVIDERS.find(item => item.id === provider || item.provider === provider)
}

function hasConfiguredKeylessRoute(namespaces: unknown[]): boolean {
  const piAi = namespaces.find(item => record(item) && item.ns === 'llm-pi-ai')
  if (!record(piAi) || !record(piAi.value) || !record(piAi.value.providers)) return false
  return Object.values(piAi.value.providers).some((profile) => {
    if (!record(profile)) return false
    const hasBaseUrl = typeof profile.baseURL === 'string' && profile.baseURL.trim().length > 0
    const hasKeyRef = typeof profile.apiKeyEnv === 'string' && profile.apiKeyEnv.trim().length > 0
    return hasBaseUrl && !hasKeyRef
  })
}

/**
 * Connect the native HTTP client to the Desktop Host; every request sends `cookie` explicitly and uses no cookie jar.
 * @param hostUrl - URL of the running Desktop Host; only its origin is used.
 * @param cookie - Desktop-private authentication header for this owned Host.
 * @param send - HTTP client for Host requests.
 * @returns metadata reads and write-only credential operations over standard RPC.
 */
export function connectDesktopWelcome(
  hostUrl: string,
  cookie: string,
  send: (input: string, init?: RequestInit) => Promise<Response> = fetch,
): DesktopWelcomeBackend {
  const origin = new URL(hostUrl).origin
  const invoke = async (
    request: { namespace: string; method: string; args: Record<string, unknown> },
    signal?: AbortSignal,
  ): Promise<unknown> => {
    const rpcId = randomUUID()
    const method = `${request.namespace}/${request.method}`
    const response = await send(new URL(`/api/${method}`, origin).href, {
      method: 'POST', redirect: 'error', ...(signal === undefined ? {} : { signal }),
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args: request.args } }),
    })
    if (!response.ok) throw new WelcomeRpcError('desktop welcome: Web request failed', 'http_error', response.status)
    const envelope: unknown = await response.json()
    if (!record(envelope) || envelope.type !== 'server-response' || envelope.rpcId !== rpcId
      || !record(envelope.result) || envelope.result.ok !== true) {
      throw new WelcomeRpcError('desktop welcome: Web RPC failed', 'rpc_error')
    }
    return envelope.result.value
  }
  const account = desktopAccountBackend(origin, invoke, cookie)
  const describeSettingsAndProviders = async () => {
    const settings = await invoke({ namespace: 'settings', method: 'describe', args: {} })
    if (!record(settings) || !Array.isArray(settings.namespaces)) {
      throw new Error('desktop welcome: missing settings namespaces')
    }
    const providers = await invoke({ namespace: 'llm', method: 'listConfigurableProviders', args: {} })
    if (!Array.isArray(providers)) throw new Error('desktop welcome: invalid provider directory')
    return {
      writableSettings: settings.writable !== false,
      namespaces: settings.namespaces as unknown[],
      providers: providers as unknown[],
    }
  }
  const collectRefs = (namespaces: unknown[], providers: unknown[]): string[] => {
    const refs: string[] = []
    for (const provider of providers) {
      if (!record(provider) || typeof provider.settingsNs !== 'string' || !Array.isArray(provider.settingsPath)) {
        throw new Error('desktop welcome: invalid provider settings address')
      }
      for (const key of provider.settingsPath as unknown[]) {
        if (typeof key !== 'string') throw new Error('desktop welcome: invalid provider settings path')
      }
      const namespace = namespaces.find(item => record(item) && item.ns === provider.settingsNs)
      const value = readPath(record(namespace) ? namespace.value : undefined, provider.settingsPath)
      if (record(value) && typeof value.apiKeyEnv === 'string' && value.apiKeyEnv.trim().length > 0) {
        refs.push(value.apiKeyEnv)
      }
    }
    const deepseek = namespaces.find(item => record(item) && item.ns === 'llm-deepseek')
    if (record(deepseek) && record(deepseek.value) && typeof deepseek.value.apiKeyEnv === 'string') {
      refs.push(deepseek.value.apiKeyEnv)
    }
    return [...new Set(refs)]
  }
  const localePreference = (namespaces: unknown[]): string | null => {
    const locale: unknown = namespaces.find((item: unknown) => record(item) && item.ns === 'locale')
    if (!record(locale) || !record(locale.value)
      || (locale.value.preference !== undefined && typeof locale.value.preference !== 'string')) {
      throw new Error('desktop welcome: invalid locale preference')
    }
    return locale.value.preference ?? null
  }
  const themePreference = (namespaces: unknown[]): WelcomeState['themePreference'] => {
    const theme = namespaces.find(item => record(item) && item.ns === 'ui-theme')
    if (theme === undefined) return 'system'
    const preference = record(theme) && record(theme.value) ? theme.value.preference : undefined
    if (preference === 'light' || preference === 'dark' || preference === 'system') return preference
    console.warn('desktop appearance: invalid Host theme preference; using system appearance')
    return 'system'
  }
  const read = async (): Promise<WelcomeState> => {
    const { writableSettings, namespaces, providers } = await describeSettingsAndProviders()
    const refs = collectRefs(namespaces, providers)
    const states: Record<string, unknown> = {}
    // credentials.describe accepts at most 64 references per request.
    for (let offset = 0; offset < refs.length; offset += 64) {
      const batch = await invoke({ namespace: 'credentials', method: 'describe', args: { refs: refs.slice(offset, offset + 64) } })
      if (!record(batch)) throw new Error('desktop welcome: invalid credential metadata')
      Object.assign(states, batch)
    }
    const anyCredentialWritable = Object.values(states).some(value => record(value) && value.writable === true)
    const hasMutableAdapterNs = writableSettings && namespaces.some(
      item => record(item) && (item.ns === 'llm-pi-ai' || item.ns === 'llm-deepseek'),
    )
    return {
      loggedIn: false,
      hasApiKey: Object.values(states).some(value => record(value) && value.configured === true)
        || hasConfiguredKeylessRoute(namespaces),
      writable: anyCredentialWritable || hasMutableAdapterNs,
      localePreference: localePreference(namespaces),
      themePreference: themePreference(namespaces),
    }
  }
  const saveLegacyKey = async (apiKey: string): Promise<WelcomeSaveOutcome> => {
    if (!validApiKey(apiKey)) return { ok: false }
    let stage: SaveStage = 'describe'
    try {
      const { namespaces, providers } = await describeSettingsAndProviders()
      const refs = collectRefs(namespaces, providers)
      const ref = refs[0]
      if (ref === undefined) return { ok: false }
      stage = 'credentials_set'
      await invoke({ namespace: 'credentials', method: 'set', args: { ref, value: apiKey } })
      return { ok: true }
    } catch (error) {
      return reportSaveFailure('saveLegacyKey', error, stage)
    }
  }
  const saveProvider = async (input: WelcomeProviderSaveInput): Promise<WelcomeSaveOutcome> => {
    const preset = findPreset(input.provider)
    const routeId = preset?.provider ?? input.provider.trim()
    if (preset === undefined && !VALID_ROUTE_PATTERN.test(routeId)) return { ok: false }

    const apiKey = (input.apiKey ?? '').trim()
    const keyRequired = preset?.keyRequired ?? false
    if (apiKey.length > 0 && !validApiKey(apiKey)) return { ok: false }
    if (apiKey.length === 0 && keyRequired) return { ok: false }

    const baseUrl = (input.baseUrl ?? '').trim() || preset?.defaultBaseUrl || ''
    if (preset?.needsBaseUrl && baseUrl.length === 0) return { ok: false }
    if (baseUrl.length > 0 && !validHttpUrl(baseUrl)) return { ok: false }

    const model = (input.model ?? '').trim()
    if (preset?.needsModel && model.length === 0) return { ok: false }

    if (input.apiKeyEnv !== undefined && !VALID_API_KEY_ENV_PATTERN.test(input.apiKeyEnv)) return { ok: false }

    let stage: SaveStage = 'describe'
    try {
      const { namespaces, providers } = await describeSettingsAndProviders()
      const matched = providers.find(
        item => record(item) && item.provider === routeId && typeof item.settingsNs === 'string' && Array.isArray(item.settingsPath),
      )
      const settingsNs = record(matched) && typeof matched.settingsNs === 'string'
        ? matched.settingsNs
        : preset?.settingsNs ?? 'llm-pi-ai'
      const settingsPath = record(matched) && Array.isArray(matched.settingsPath)
        ? (matched.settingsPath as string[])
        : preset?.settingsPath ?? ['providers', routeId]
      const namespace = namespaces.find(item => record(item) && item.ns === settingsNs)
      const existingProfile = readPath(record(namespace) ? namespace.value : undefined, settingsPath)
      const existingRef = record(existingProfile) && typeof existingProfile.apiKeyEnv === 'string' && existingProfile.apiKeyEnv.trim().length > 0
        ? existingProfile.apiKeyEnv.trim()
        : undefined
      const isPiAi = settingsNs === 'llm-pi-ai'
      const defaultKeyRef = existingRef || preset?.apiKeyEnv || deriveKeyRef(routeId)
      const keyRef = isPiAi ? (input.apiKeyEnv ?? defaultKeyRef) : defaultKeyRef

      const ops: Array<{ op: 'set'; path: string[]; value: unknown }> = []
      const hasCustomBaseUrl = (input.baseUrl ?? '').trim().length > 0 || (preset?.needsBaseUrl === true && baseUrl.length > 0)
      if (isPiAi) {
        if (apiKey.length > 0 && (existingRef === undefined || existingRef !== keyRef)) {
          ops.push({ op: 'set', path: [...settingsPath, 'apiKeyEnv'], value: keyRef })
        }
        if (hasCustomBaseUrl) {
          ops.push({ op: 'set', path: [...settingsPath, 'baseURL'], value: baseUrl })
        }
        const apiProtocol = input.api?.trim() || preset?.api
        if (apiProtocol !== undefined && apiProtocol.length > 0 && (!record(existingProfile) || typeof existingProfile.api !== 'string')) {
          ops.push({ op: 'set', path: [...settingsPath, 'api'], value: apiProtocol })
        }
        if (model.length > 0) {
          ops.push({ op: 'set', path: [...settingsPath, 'models'], value: [{ id: model }] })
        }
      } else if (hasCustomBaseUrl) {
        ops.push({ op: 'set', path: [...settingsPath, 'baseURL'], value: baseUrl })
      }

      if (apiKey.length > 0) {
        stage = 'credentials_set'
        await invoke({ namespace: 'credentials', method: 'set', args: { ref: keyRef, value: apiKey } })
      }
      if (ops.length > 0) {
        stage = 'settings_mutate'
        const expectedRevision = record(namespace) && typeof namespace.revision === 'number'
          ? namespace.revision
          : undefined
        await invoke({
          namespace: 'settings',
          method: 'mutate',
          args: {
            ns: settingsNs,
            ops,
            ...(expectedRevision === undefined ? {} : { expectedRevision }),
          },
        })
      }
      return { ok: true }
    } catch (error) {
      return reportSaveFailure('saveProvider', error, stage)
    }
  }
  return {
    account,
    read,
    analyticsEnabled() {
      return Promise.resolve(false)
    },
    report(_event) { return Promise.resolve() },
    async readLocalePreference() {
      const settings = await invoke({ namespace: 'settings', method: 'describe', args: {} })
      if (!record(settings) || !Array.isArray(settings.namespaces)) throw new Error('desktop welcome: missing settings namespaces')
      return localePreference(settings.namespaces)
    },
    save(input) {
      return typeof input === 'string' ? saveLegacyKey(input) : saveProvider(input)
    },
    saveProvider,
  }
}
