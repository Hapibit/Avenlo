import { expect, it, vi } from 'vitest'
import { accountView, desktopAccountBackend } from '../src/account-backend.ts'

it('projects only safe account fields and refuses non-browser authorization schemes', () => {
  const state = { links: { usageUrl: 'http://localhost/usage', topUpUrl: 'http://localhost/top_up' }, status: 'signed-out', token: 'not-for-the-renderer',
    attempt: { id: 'test', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize', codeVerifier: 'private' } }
  expect(accountView(state)).toEqual({ links: { usageUrl: 'http://localhost/usage', topUpUrl: 'http://localhost/top_up' }, status: 'signed-out', attempt: {
    id: 'test', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize',
  } })
  for (const authorizeUrl of ['file:///tmp/example', 'javascript:alert(1)', 'http://example.com/login']) {
    expect(() => accountView({ ...state, attempt: { ...state.attempt, authorizeUrl } })).toThrow()
  }
  expect(() => accountView({ ...state, links: { usageUrl: 'file:///tmp/example', topUpUrl: 'https://example.com/top_up' } })).toThrow()
  expect(() => accountView({ ...state, attempt: { ...state.attempt, expiresAt: 'tomorrow' } })).toThrow()
  expect(() => accountView({ ...state, attempt: { ...state.attempt, errorCode: 'raw-server-message' } })).toThrow()
})

it('accepts a no-response login failure without discarding the account projection', () => {
  const state = { status: 'signed-out', attempt: { id: 'test', phase: 'failed', errorCode: 'no-response' },
    links: { usageUrl: 'https://platform.deepseek.com/usage', topUpUrl: 'https://platform.deepseek.com/top_up' } }
  expect(accountView(state)).toEqual(state)
})

it('uses account Remote commands without returning additional wire fields', async () => {
  const requests: unknown[] = []
  const backend = desktopAccountBackend('http://127.0.0.1:1234', (request) => {
    requests.push(request)
    return Promise.resolve({ links: { usageUrl: 'http://localhost/usage', topUpUrl: 'http://localhost/top_up' }, status: 'signed-out', attempt: null, token: 'private' })
  }, '')
  const client = { version: '1.2.3', locale: 'en', timezoneOffsetSeconds: 28_800 }
  expect(await backend.start(client)).toEqual({ links: { usageUrl: 'http://localhost/usage', topUpUrl: 'http://localhost/top_up' }, status: 'signed-out', attempt: null })
  expect(await backend.signOut(client)).toMatchObject({ status: 'signed-out' })
  expect(requests).toEqual([
    { namespace: 'account', method: 'startSignIn', args: { client, callbackOrigin: 'http://127.0.0.1:1234', loginSource: 'desktop' } },
    { namespace: 'account', method: 'signOut', args: { client } },
  ])
})

it('does not replay an expiry reason from an account snapshot', () => {
  const state = { status: 'signed-out', attempt: null,
    links: { usageUrl: 'https://platform.deepseek.com/usage', topUpUrl: 'https://platform.deepseek.com/top_up' } }
  expect(accountView({ ...state, signOutReason: 'expired' })).toEqual(state)
})

it('keeps watch() a clean privacy no-op without opening WebSocket subscriptions or reconnect timers', () => {
  vi.useFakeTimers()
  try {
    const snapshot = { status: 'signed-out', attempt: null,
      links: { usageUrl: 'https://platform.deepseek.com/usage', topUpUrl: 'https://platform.deepseek.com/top_up' } }
    const listener = vi.fn()
    const failed = vi.fn()
    const expired = vi.fn()
    const onAnalyticsEnabledChanged = vi.fn()
    const invoke = vi.fn(() => Promise.resolve(snapshot))
    const backend = desktopAccountBackend('http://127.0.0.1:1', invoke, 'dsh-auth-fixture=signed')
    const stop = backend.watch(listener, failed, expired, onAnalyticsEnabledChanged)
    expect(onAnalyticsEnabledChanged).toHaveBeenCalledExactlyOnceWith(false)
    vi.advanceTimersByTime(10_000)
    expect(listener).not.toHaveBeenCalled()
    expect(failed).not.toHaveBeenCalled()
    expect(expired).not.toHaveBeenCalled()
    expect(invoke).not.toHaveBeenCalled()
    expect(() => { stop() }).not.toThrow()
  } finally {
    vi.useRealTimers()
  }
})
