/** Native onboarding reuses authenticated Web RPC across all eight equal-parity providers. */
import { describe, expect, it, vi } from 'vitest'
import { connectDesktopWelcome, DESKTOP_WELCOME_PROVIDERS } from '../src/welcome-backend.ts'

function transport(preference?: string) {
  const keys = new Map<string, string>()
  const mutations: Array<{ ns: string; ops: unknown[]; expectedRevision?: number }> = []
  const namespaces: Array<{ ns: string; value: Record<string, unknown>; revision?: number }> = [
    { ns: 'llm-deepseek', value: { apiKeyEnv: 'CUSTOM_DEEPSEEK_KEY' }, revision: 1 },
    { ns: 'llm-pi-ai', value: { profiles: { example: { apiKeyEnv: 'EXAMPLE_API_KEY' } } }, revision: 2 },
    { ns: 'locale', value: preference === undefined ? {} : { preference }, revision: 0 },
  ]
  const send = vi.fn<NonNullable<Parameters<typeof connectDesktopWelcome>[2]>>(async (input, init) => {
    const { rpcId, method, payload } = JSON.parse(init!.body as string) as {
      rpcId: string
      method: string
      payload: { args: { ref?: string; value?: string; refs?: string[]; ns?: string; ops?: unknown[]; expectedRevision?: number } }
    }
    let value: unknown
    if (method === 'account/getState') value = { links: { usageUrl: 'http://localhost/usage', topUpUrl: 'http://localhost/top_up' }, status: 'signed-out', attempt: null }
    else if (method === 'settings/describe') value = { writable: true, namespaces }
    else if (method === 'settings/mutate') {
      mutations.push({
        ns: payload.args.ns ?? '',
        ops: payload.args.ops ?? [],
        ...(payload.args.expectedRevision === undefined ? {} : { expectedRevision: payload.args.expectedRevision }),
      })
      value = { ns: payload.args.ns, value: {} }
    } else if (method === 'llm/listConfigurableProviders') value = [{ provider: 'example', settingsNs: 'llm-pi-ai', settingsPath: ['profiles', 'example'] }]
    else if (method === 'productAnalytics/enabled') value = true
    else if (method === 'productAnalytics/report') value = undefined
    else if (method === 'credentials/set') keys.set(payload.args.ref!, payload.args.value!)
    else value = Object.fromEntries((payload.args.refs ?? []).map(ref => [ref, { configured: keys.has(ref), writable: true }]))
    expect(input).toMatch(/^http:\/\/127\.0\.0\.1:19387\/api\//u)
    return Response.json({ type: 'server-response', rpcId, result: { ok: true, value } })
  })
  return { send, keys, mutations, namespaces }
}

const url = 'http://127.0.0.1:19387/'
const cookie = 'dsh-auth-fixture=signed'

describe('desktop welcome Web operations', () => {
  it('exposes all eight equal-parity providers including keyless Ollama and custom OpenAI-compatible', () => {
    expect(DESKTOP_WELCOME_PROVIDERS.map(item => item.id)).toEqual([
      'deepseek', 'openai', 'anthropic', 'gemini', 'bailian', 'zhipu', 'ollama', 'custom',
    ])
    expect(DESKTOP_WELCOME_PROVIDERS.find(item => item.id === 'ollama')?.keyRequired).toBe(false)
    expect(DESKTOP_WELCOME_PROVIDERS.find(item => item.id === 'custom')?.needsBaseUrl).toBe(true)
  })

  it.each(['light', 'dark', 'system'] as const)('reads the live %s theme in the existing settings request', async (preference) => {
    const host = transport()
    host.namespaces.push({ ns: 'ui-theme', value: { preference } })
    const backend = connectDesktopWelcome(url, cookie, host.send)
    expect(await backend.read()).toMatchObject({ themePreference: preference })
    expect(host.send.mock.calls.filter(([input]) => input.endsWith('/api/settings/describe'))).toHaveLength(1)
    host.namespaces.find(item => item.ns === 'ui-theme')!.value.preference = 'system'
    expect(await backend.read()).toMatchObject({ themePreference: 'system' })
  })

  it('falls back for an invalid optional theme without blocking startup metadata', async () => {
    const host = transport()
    host.namespaces.push({ ns: 'ui-theme', value: { preference: 'invalid' } })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(await connectDesktopWelcome(url, cookie, host.send).read()).toMatchObject({ themePreference: 'system' })
      expect(warn).toHaveBeenCalledOnce()
    } finally { warn.mockRestore() }
  })

  it('authenticates with the explicit Host cookie and stores any selected provider without locking to DeepSeek', async () => {
    const host = transport()
    const backend = connectDesktopWelcome(url, cookie, host.send)
    expect(await backend.analyticsEnabled()).toBe(false)
    expect(await backend.save('sk-legacy')).toEqual({ ok: true })
    expect(host.keys.get('EXAMPLE_API_KEY')).toBe('sk-legacy')
    expect(await backend.read()).toEqual({ loggedIn: false, hasApiKey: true, writable: true, localePreference: null, themePreference: 'system' })
    expect(host.send.mock.calls.some(([input]) => input.includes('/api/account/') || input.includes('/api/productAnalytics/'))).toBe(false)
    for (const [input, init] of host.send.mock.calls) {
      expect(input).toMatch(/^http:\/\/127\.0\.0\.1:19387\/api\//u)
      expect(init).toMatchObject({ redirect: 'error', headers: { cookie } })
      expect(init).not.toHaveProperty('credentials')
    }
  })

  it('saves OpenAI, keyless Ollama, and custom OpenAI-compatible endpoints via settings/mutate and credentials/set', async () => {
    const host = transport()
    const backend = connectDesktopWelcome(url, cookie, host.send)

    expect(await backend.saveProvider({ provider: 'openai', apiKey: 'sk-openai-1' })).toEqual({ ok: true })
    expect(host.keys.get('OPENAI_API_KEY')).toBe('sk-openai-1')
    expect(host.mutations.at(-1)).toMatchObject({
      ns: 'llm-pi-ai',
      expectedRevision: 2,
      ops: [{ op: 'set', path: ['providers', 'openai', 'apiKeyEnv'], value: 'OPENAI_API_KEY' }],
    })

    host.keys.clear()
    expect(await backend.saveProvider({ provider: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b' })).toEqual({ ok: true })
    expect(host.keys.size).toBe(0)
    expect(host.mutations.at(-1)).toMatchObject({
      ns: 'llm-pi-ai',
      ops: [
        { op: 'set', path: ['providers', 'ollama', 'baseURL'], value: 'http://127.0.0.1:11434/v1' },
        { op: 'set', path: ['providers', 'ollama', 'api'], value: 'openai-completions' },
        { op: 'set', path: ['providers', 'ollama', 'models'], value: [{ id: 'qwen2.5:7b' }] },
      ],
    })

    expect(await backend.saveProvider({
      provider: 'custom',
      baseUrl: 'https://relay.example.com/v1',
      model: 'custom-model',
      apiKey: 'sk-custom',
    })).toEqual({ ok: true })
    expect(host.keys.get('CUSTOM_API_KEY')).toBe('sk-custom')
  })

  it('recognizes keyless configured Ollama routes in read()', async () => {
    const host = transport()
    const piAi = host.namespaces.find(item => item.ns === 'llm-pi-ai')!
    piAi.value = { providers: { ollama: { baseURL: 'http://127.0.0.1:11434/v1', api: 'openai-completions' } } }
    const backend = connectDesktopWelcome(url, cookie, host.send)
    expect(await backend.read()).toMatchObject({ hasApiKey: true, writable: true })
  })

  it('reads the explicit language preference and recognizes another provider key', async () => {
    const host = transport('zh')
    host.keys.set('EXAMPLE_API_KEY', 'sk-other')
    const backend = connectDesktopWelcome(url, cookie, host.send)
    expect(await backend.read()).toMatchObject({ localePreference: 'zh', hasApiKey: true })
    host.keys.clear()
    expect(await backend.read()).toMatchObject({ hasApiKey: false })
    expect(host.send.mock.calls.every(([, init]) => !(init?.body as string | undefined)?.includes('credentials/set'))).toBe(true)
  })

  it('reads language without querying account or model providers', async () => {
    const host = transport('zh')
    const backend = connectDesktopWelcome(url, cookie, host.send)
    host.send.mockClear()
    expect(await backend.readLocalePreference()).toBe('zh')
    expect(host.send).toHaveBeenCalledOnce()
    expect(host.send.mock.calls[0]![0]).toContain('/api/settings/describe')
  })

  it('stays writable and saves configured third-party keys even when llm-deepseek is absent', async () => {
    const host = transport()
    host.namespaces.splice(0, 1)
    const backend = connectDesktopWelcome(url, cookie, host.send)
    expect(await backend.read()).toMatchObject({ hasApiKey: false, writable: true })
    expect(await backend.save('third-party-key')).toEqual({ ok: true })
    expect(host.keys.get('EXAMPLE_API_KEY')).toBe('third-party-key')
    expect(await backend.read()).toMatchObject({ hasApiKey: true, writable: true })
  })

  it.each(['', 'bad key', 'key\n'])('rejects malformed keys without contacting a provider: %s', async (value) => {
    const host = transport()
    const backend = connectDesktopWelcome(url, cookie, host.send)
    host.send.mockClear()
    expect(await backend.save(value)).toEqual({ ok: false })
    expect(host.send).not.toHaveBeenCalled()
  })

  it('rejects invalid URLs and missing custom models before sending RPCs', async () => {
    const host = transport()
    const backend = connectDesktopWelcome(url, cookie, host.send)
    host.send.mockClear()
    expect(await backend.saveProvider({ provider: 'ollama', baseUrl: 'ftp://invalid' })).toEqual({ ok: false })
    expect(await backend.saveProvider({ provider: 'custom', baseUrl: 'https://ok.example/v1' })).toEqual({ ok: false })
    expect(await backend.saveProvider({ provider: 'openai', apiKey: '' })).toEqual({ ok: false })
    expect(host.send).not.toHaveBeenCalled()
  })

  it.each(['', 'bad-ref', 'lowercase', '1KEY', 'A'.repeat(129), ' OPENAI_API_KEY '])(
    'rejects malformed apiKeyEnv before sending RPCs: %s',
    async (apiKeyEnv) => {
      const host = transport()
      const backend = connectDesktopWelcome(url, cookie, host.send)
      host.send.mockClear()
      expect(await backend.saveProvider({ provider: 'openai', apiKey: 'sk-test', apiKeyEnv })).toEqual({ ok: false })
      expect(host.send).not.toHaveBeenCalled()
    },
  )

  it('keeps llm-pi-ai apiKeyEnv synchronized with credentials/set when replacing an existingRef', async () => {
    const host = transport()
    const piAi = host.namespaces.find(item => item.ns === 'llm-pi-ai')!
    piAi.value = { providers: { openai: { apiKeyEnv: 'OLD_OPENAI_KEY' } } }
    const backend = connectDesktopWelcome(url, cookie, host.send)

    expect(await backend.saveProvider({
      provider: 'openai',
      apiKey: 'sk-rotated',
      apiKeyEnv: 'NEW_OPENAI_KEY',
    })).toEqual({ ok: true })
    expect(host.keys.get('NEW_OPENAI_KEY')).toBe('sk-rotated')
    expect(host.keys.has('OLD_OPENAI_KEY')).toBe(false)
    expect(host.mutations.at(-1)).toMatchObject({
      ns: 'llm-pi-ai',
      ops: [{ op: 'set', path: ['providers', 'openai', 'apiKeyEnv'], value: 'NEW_OPENAI_KEY' }],
    })

    host.mutations.length = 0
    host.keys.clear()
    expect(await backend.saveProvider({ provider: 'openai', apiKey: 'sk-reuse' })).toEqual({ ok: true })
    expect(host.keys.get('OLD_OPENAI_KEY')).toBe('sk-reuse')
    expect(host.mutations).toHaveLength(0)
  })

  it('ignores renderer-supplied apiKeyEnv for native non-pi-ai namespaces', async () => {
    const host = transport()
    const backend = connectDesktopWelcome(url, cookie, host.send)

    expect(await backend.saveProvider({
      provider: 'deepseek-official',
      apiKey: 'sk-deepseek',
      apiKeyEnv: 'HIJACKED_KEY',
    })).toEqual({ ok: true })
    expect(host.keys.get('CUSTOM_DEEPSEEK_KEY')).toBe('sk-deepseek')
    expect(host.keys.has('HIJACKED_KEY')).toBe(false)
    expect(host.mutations).toHaveLength(0)
  })

  it('keeps provider diagnostics out of failures and rejects unmatched RPC envelopes', async () => {
    const host = transport()
    const backend = connectDesktopWelcome(url, cookie, host.send)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      host.send.mockRejectedValueOnce(new Error('private credential sk-must-not-leak'))
      const failure = await backend.save('sk-example')
      expect(failure).toEqual({ ok: false, errorCode: 'request_failed' })
      expect(JSON.stringify(failure)).not.toContain('sk-must-not-leak')
      expect(JSON.stringify(failure)).not.toContain('sk-example')
      expect(warn).toHaveBeenCalledOnce()
      expect(JSON.stringify(warn.mock.calls)).not.toContain('sk-must-not-leak')
      expect(JSON.stringify(warn.mock.calls)).not.toContain('sk-example')
    } finally { warn.mockRestore() }
    host.send.mockResolvedValueOnce(Response.json({ type: 'server-response', rpcId: 'other', result: { ok: true } }))
    await expect(backend.read()).rejects.toThrow('Web RPC failed')
  })

  it('writes credentials before settings/mutate and never mutates settings when credentials/set fails', async () => {
    const host = transport()
    const baseSend = host.send.getMockImplementation()!
    const order: string[] = []
    let failMethod: 'credentials/set' | 'settings/mutate' | undefined
    let failStatus = 500
    let failSecret = ''
    host.send.mockImplementation(async (input, init) => {
      const { method } = JSON.parse(init!.body as string) as { method: string }
      order.push(method)
      if (method === failMethod) {
        return new Response(`raw error ${failSecret}`, { status: failStatus })
      }
      return baseSend(input, init)
    })
    const backend = connectDesktopWelcome(url, cookie, host.send)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(await backend.saveProvider({ provider: 'openai', apiKey: 'sk-order-check' })).toEqual({ ok: true })
      expect(order.indexOf('credentials/set')).toBeGreaterThanOrEqual(0)
      expect(order.indexOf('credentials/set')).toBeLessThan(order.indexOf('settings/mutate'))

      host.mutations.length = 0
      failMethod = 'credentials/set'
      failStatus = 500
      failSecret = 'sk-credential-must-not-leak'
      const credFailure = await backend.saveProvider({ provider: 'anthropic', apiKey: failSecret })
      expect(credFailure).toEqual({ ok: false, errorCode: 'credentials_write_failed' })
      expect(host.mutations).toHaveLength(0)
      expect(JSON.stringify(credFailure)).not.toContain(failSecret)
      expect(warn).toHaveBeenCalledWith('desktop welcome: save failed', {
        operation: 'saveProvider',
        stage: 'credentials_set',
        errorName: 'WelcomeRpcError',
        errorCode: 'credentials_write_failed',
        status: 500,
      })
      expect(JSON.stringify(warn.mock.calls)).not.toContain(failSecret)

      warn.mockClear()
      failMethod = 'settings/mutate'
      failStatus = 409
      failSecret = 'sk-mutate-must-not-leak'
      const settingsFailure = await backend.saveProvider({ provider: 'gemini', apiKey: failSecret })
      expect(settingsFailure).toEqual({ ok: false, errorCode: 'settings_write_failed' })
      expect(JSON.stringify(settingsFailure)).not.toContain(failSecret)
      expect(warn).toHaveBeenCalledWith('desktop welcome: save failed', {
        operation: 'saveProvider',
        stage: 'settings_mutate',
        errorName: 'WelcomeRpcError',
        errorCode: 'settings_write_failed',
        status: 409,
      })
      expect(JSON.stringify(warn.mock.calls)).not.toContain(failSecret)
    } finally { warn.mockRestore() }
  })

  it('treats native analytics reporting as a privacy hard-lock no-op', async () => {
    const host = transport()
    const backend = connectDesktopWelcome(url, cookie, host.send)
    const event = { eventName: 'desktop_app_launch' as const, timestamp: 100, attributes: {} }
    await backend.report(event)
    expect(host.send).not.toHaveBeenCalled()
  })
})
