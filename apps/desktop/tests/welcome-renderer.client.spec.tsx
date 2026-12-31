// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Welcome, type ExtendedWelcomeApi } from '../src/client/WelcomePage.tsx'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveDesktopLocale } from '../src/locale.ts'
import type { AccountView } from '@deepseek-ai/dsh-deepseek-account/types'
import type { WelcomeNotice, WelcomeProviderSavePayload, WelcomeSaveResult } from '../src/welcome-api.ts'

const html = readFileSync(join(import.meta.dirname, '../renderer/welcome.html'), 'utf8')
afterEach(cleanup)

function mount(
  language = 'zh-CN',
  options: {
    takeNotice?: ReturnType<typeof vi.fn<() => Promise<WelcomeNotice | undefined>>>
    withSaveProvider?: boolean
  } = {},
) {
  cleanup()
  const stopAccount = vi.fn()
  const saveProvider = options.withSaveProvider === false
    ? undefined
    : vi.fn<(input: WelcomeProviderSavePayload) => Promise<WelcomeSaveResult>>().mockResolvedValue({ ok: true })
  const saveApiKey = vi.fn<(value: string) => Promise<WelcomeSaveResult>>().mockResolvedValue({ ok: true })
  const skip = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  const analytics = vi.fn(async (_event: string, _attributes: object) => {})
  const onAccountState = vi.fn((_listener: (state: AccountView) => void) => stopAccount)
  const api: ExtendedWelcomeApi = {
    takeNotice: options.takeNotice ?? vi.fn<() => Promise<WelcomeNotice | undefined>>().mockResolvedValue(undefined),
    analytics,
    analyticsEnabled: async () => true,
    onAccountState,
    startSignIn: vi.fn(async (): Promise<AccountView> => ({ links: { usageUrl: 'http://localhost/usage', topUpUrl: 'http://localhost/top_up' }, status: 'signed-out', attempt: null })),
    cancelSignIn: vi.fn(async (): Promise<AccountView> => ({ links: { usageUrl: 'http://localhost/usage', topUpUrl: 'http://localhost/top_up' }, status: 'signed-out', attempt: null })),
    copySignInLink: vi.fn(async () => undefined),
    ...resolveDesktopLocale(language),
    saveApiKey,
    ...(saveProvider === undefined ? {} : { saveProvider }),
    skip,
  }
  const mounted = render(<Welcome api={api} />)
  const input = () => document.querySelector<HTMLInputElement>('#key-input')!
  const button = (id: string) => document.querySelector<HTMLButtonElement>(id)!
  const enterKey = (value: string) => {
    fireEvent.change(input(), { target: { value } })
  }
  const submit = () => fireEvent.submit(document.querySelector('form')!)
  return {
    document, api, analytics, saveProvider, saveApiKey, skip, onAccountState,
    input, button, enterKey, submit, unmount: mounted.unmount, stopAccount,
  }
}

describe('desktop single-step equal-parity welcome presentation', () => {
  it.each(['zh-CN', 'en'])('renders all eight providers directly in neutral order without DeepSeek-first bias (%s)', (language) => {
    const view = mount(language)
    expect(view.document.documentElement.lang).toBe(language)
    expect(view.document.querySelector('img')!.getAttribute('src')).toBe('assets/welcome-brand.svg')
    const radios = screen.getAllByRole('radio')
    expect(radios).toHaveLength(8)
    expect(radios[0]!.id).toBe('provider-anthropic')
    expect(radios.map(el => el.id)).toEqual([
      'provider-anthropic',
      'provider-bailian',
      'provider-deepseek',
      'provider-gemini',
      'provider-openai',
      'provider-zhipu',
      'provider-ollama',
      'provider-custom',
    ])
    expect(view.document.querySelector('#key-description')!.textContent).not.toContain('DeepSeek 官方')
    expect(view.document.querySelector('#key-description')!.textContent).not.toContain('official DeepSeek')
  })

  it('supports keyboard navigation across providers and keyless Ollama submission', async () => {
    const view = mount('zh-CN')
    const first = view.button('#provider-anthropic')
    first.focus()
    fireEvent.keyDown(first, { key: 'ArrowLeft' })
    expect(view.document.activeElement).toBe(view.button('#provider-custom'))
    fireEvent.keyDown(view.button('#provider-custom'), { key: 'ArrowLeft' })
    expect(view.document.activeElement).toBe(view.button('#provider-ollama'))
    expect(view.button('#save-key').disabled).toBe(false)
    view.submit()
    await vi.waitFor(() => {
      expect(view.saveProvider).toHaveBeenCalledExactlyOnceWith({
        provider: 'ollama',
        baseUrl: 'http://127.0.0.1:11434/v1',
      })
    })
    expect(await screen.findByRole('status')).toBeTruthy()
  })

  it('sends one trimmed key via saveProvider, prevents competing actions, and clears it after saving', async () => {
    const view = mount()
    const saved = Promise.withResolvers<WelcomeSaveResult>()
    view.saveProvider!.mockReturnValue(saved.promise)
    fireEvent.click(view.button('#provider-openai'))
    view.enterKey('  sk-openai-example  ')
    view.submit()
    view.submit()
    fireEvent.click(view.button('#skip-key'))
    expect(view.saveProvider).toHaveBeenCalledExactlyOnceWith({ provider: 'openai', apiKey: 'sk-openai-example' })
    expect(view.skip).not.toHaveBeenCalled()
    expect(view.button('#save-key').disabled).toBe(true)
    expect(view.analytics).not.toHaveBeenCalled()
    saved.resolve({ ok: true })
    await vi.waitFor(() => { expect(view.input().value).toBe('') })
    expect(view.document.body.textContent).not.toContain('sk-openai-example')
  })

  it('shows unavailable status uniformly across all providers when legacy IPC omits saveProvider', () => {
    const view = mount('zh-CN', { withSaveProvider: false })
    for (const selector of ['#provider-anthropic', '#provider-deepseek', '#provider-openai']) {
      fireEvent.click(view.button(selector))
      expect(view.button('#save-key').disabled).toBe(true)
      expect(view.document.querySelector('#key-unavailable')!.textContent).toBe(view.api.messages.welcomeProviderBridgeUnavailable)
    }
  })

  it.each(['', 'bad key', '密钥', 'DEEPSEEK_API_KEY=sk-example', '"sk-example"', '`sk-example`'])(
    'rejects invalid input before sending it: %s', (value) => {
      const view = mount()
      view.enterKey(value)
      view.submit()
      expect(view.saveProvider).not.toHaveBeenCalled()
      expect(view.saveApiKey).not.toHaveBeenCalled()
      expect(view.document.querySelector<HTMLElement>('#key-error')!.hidden).toBe(false)
      expect(view.input().getAttribute('aria-invalid')).toBe('true')
    },
  )

  it('builds aria-describedby solely from currently rendered and visible elements', () => {
    const view = mount()
    const describedIds = () => (view.input().getAttribute('aria-describedby') ?? '').split(/\s+/u).filter(Boolean)
    const expectLiveTargets = (expected: string[]) => {
      expect(describedIds()).toEqual(expected)
      for (const id of expected) {
        const el = view.document.getElementById(id)
        expect(el).not.toBeNull()
        expect(el!.hidden).toBe(false)
      }
    }
    expectLiveTargets(['key-description'])
    fireEvent.click(view.button('#provider-ollama'))
    expectLiveTargets(['key-description', 'key-hint'])
    view.enterKey('bad key')
    view.submit()
    expectLiveTargets(['key-description', 'key-hint', 'key-error'])
    fireEvent.click(view.button('#provider-deepseek'))
    expectLiveTargets(['key-description'])
    view.submit()
    expectLiveTargets(['key-description', 'key-error'])
  })

  it('retains an unsaved draft and allows retry after a refused save', async () => {
    const view = mount()
    view.saveProvider!.mockResolvedValue({ ok: false })
    view.enterKey('sk-retry')
    view.submit()
    await vi.waitFor(() => { expect(view.button('#save-key').disabled).toBe(false) })
    expect(view.input().value).toBe('sk-retry')
    expect(view.document.querySelector('#key-error')!.textContent).toBe(view.api.messages.welcomeKeyFailed)
    view.saveProvider!.mockResolvedValue({ ok: true })
    view.submit()
    await vi.waitFor(() => { expect(view.input().value).toBe('') })
  })

  it('clears the entered API key when switching providers so credentials cannot cross-submit', () => {
    const view = mount()
    view.enterKey('sk-anthropic-secret')
    expect(view.input().value).toBe('sk-anthropic-secret')
    fireEvent.click(view.button('#provider-openai'))
    expect(view.input().value).toBe('')
  })

  it('keeps visible copy in the shell dictionaries and denies network access', () => {
    expect([...html.matchAll(/>([^<]*\p{L}[^<]*)</gu)]).toEqual([])
    expect(html).toContain("default-src 'none'")
    expect(html).toContain("form-action 'none'")
  })
})

it('omits dead DeepSeek OAuth views and never emits analytics events even on account state updates', async () => {
  const view = mount('en')
  expect(view.document.querySelector('#auth-page')).toBeNull()
  expect(view.document.querySelector('#auth-actions')).toBeNull()
  const receive = (state: AccountView) => { act(() => { view.onAccountState.mock.calls[0]![0](state) }) }
  receive({ status: 'signed-out', links: { usageUrl: '', topUpUrl: '' }, attempt: { id: 'expired' as NonNullable<AccountView['attempt']>['id'], phase: 'expired' } })
  expect(view.document.querySelector('#auth-page')).toBeNull()
  expect(view.document.querySelector<HTMLElement>('#key-form')!.hidden).toBe(false)
  expect(view.analytics).not.toHaveBeenCalled()
})

it('keeps the one-time notice toast usable and releases the account subscription on unmount', async () => {
  const takeNotice = vi.fn<() => Promise<WelcomeNotice | undefined>>().mockResolvedValueOnce('credentials-reset').mockResolvedValue(undefined)
  const view = mount('zh-CN', { takeNotice })
  await act(async () => {})
  expect(screen.getByRole('alert').textContent).toBe(view.api.messages.welcomeCredentialsReset)
  view.unmount()
  expect(view.stopAccount).toHaveBeenCalledOnce()
})
