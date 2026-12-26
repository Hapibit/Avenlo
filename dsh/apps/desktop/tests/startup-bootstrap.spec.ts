/** Concurrent desktop startup bootstrap checks and cold-start timing telemetry. */

import { describe, expect, it, vi } from 'vitest'
import {
  createStartupTimer,
  formatStartupTimingReport,
  runConcurrentStartupChecks,
} from '../src/startup-bootstrap.ts'

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('startup-bootstrap', () => {
  it('runs independent startup checks concurrently so wall time is strictly less than serial delay sum', async () => {
    const authDelayMs = 60
    const welcomeDelayMs = 60
    const analyticsDelayMs = 60
    const localeDelayMs = 60
    const welcomeHandle = { id: 'welcome-client' }

    const startedAt = performance.now()
    const result = await runConcurrentStartupChecks({
      authenticate: async () => {
        await delay(authDelayMs)
        return 'dsh_session=cookie-value'
      },
      connectWelcome: async () => {
        await delay(welcomeDelayMs)
        return welcomeHandle
      },
      checkAnalyticsEnabled: async (welcome) => {
        expect(welcome).toBe(welcomeHandle)
        await delay(analyticsDelayMs)
        return true
      },
      readLocalePreference: async (welcome) => {
        expect(welcome).toBe(welcomeHandle)
        await delay(localeDelayMs)
        return 'zh-CN'
      },
    })
    const wallMs = performance.now() - startedAt

    expect(result.hostCookie).toBe('dsh_session=cookie-value')
    expect(result.welcome).toBe(welcomeHandle)
    expect(result.analyticsEnabled).toBe(true)
    expect(result.localePreference).toBe('zh-CN')
    expect(result.localePreferencePromise).toBeUndefined()

    const { auth = 0, welcome = 0, analytics = 0, locale = 0 } = result.timings.phases
    expect(auth).toBeGreaterThanOrEqual(40)
    expect(welcome).toBeGreaterThanOrEqual(40)
    expect(analytics).toBeGreaterThanOrEqual(40)
    expect(locale).toBeGreaterThanOrEqual(40)
    // Two concurrent pairs (~120ms critical path) must beat the 4-step serial sum (~240ms+).
    const serialPhaseSumMs = auth + welcome + analytics + locale
    expect(wallMs).toBeLessThan(serialPhaseSumMs * 0.85)
    expect(result.timings.totalMs).toBeLessThan(serialPhaseSumMs)
  })

  it('overlaps post-welcome probes with a slower authenticate handshake without auth ordering races', async () => {
    const authGate = Promise.withResolvers<string>()
    const welcomeGate = Promise.withResolvers<{ tag: string }>()
    const analyticsGate = Promise.withResolvers<boolean>()
    const localeGate = Promise.withResolvers<string | null>()
    const events: string[] = []

    const pending = runConcurrentStartupChecks({
      authenticate: async () => {
        events.push('auth:start')
        const value = await authGate.promise
        events.push('auth:end')
        return value
      },
      connectWelcome: async () => {
        events.push('welcome:start')
        const value = await welcomeGate.promise
        events.push('welcome:end')
        return value
      },
      checkAnalyticsEnabled: async () => {
        events.push('analytics:start')
        const value = await analyticsGate.promise
        events.push('analytics:end')
        return value
      },
      readLocalePreference: async () => {
        events.push('locale:start')
        const value = await localeGate.promise
        events.push('locale:end')
        return value
      },
    })

    // Both independent handshakes start immediately before either completes.
    expect(events).toEqual(['auth:start', 'welcome:start'])

    // Even while authenticate is still pending, resolving connectWelcome starts both probes concurrently.
    welcomeGate.resolve({ tag: 'connected' })
    await flushMicrotasks()
    expect(events).toEqual(['auth:start', 'welcome:start', 'welcome:end', 'analytics:start', 'locale:start'])

    analyticsGate.resolve(false)
    localeGate.resolve('en')
    await flushMicrotasks()
    expect(events).toContain('analytics:end')
    expect(events).toContain('locale:end')

    authGate.resolve('session=ok')
    const result = await pending
    expect(result).toMatchObject({
      hostCookie: 'session=ok',
      welcome: { tag: 'connected' },
      analyticsEnabled: false,
      localePreference: 'en',
    })
  })

  it('supports deferred locale prefetch so backend readiness does not wait on slow locale reads', async () => {
    let clock = 100
    const timer = createStartupTimer({ now: () => clock })
    const localeGate = Promise.withResolvers<string | null>()
    const readLocalePreference = vi.fn(() => localeGate.promise)

    const result = await runConcurrentStartupChecks({
      authenticate: async () => {
        clock += 15
        return 'cookie=1'
      },
      connectWelcome: async () => {
        clock += 20
        return { name: 'welcome' }
      },
      checkAnalyticsEnabled: async () => {
        clock += 10
        return true
      },
      readLocalePreference,
      awaitLocalePreference: false,
      timer,
    })

    expect(readLocalePreference).toHaveBeenCalledOnce()
    expect('localePreference' in result).toBe(false)
    expect(result.localePreferencePromise).toBeDefined()

    clock += 25
    localeGate.resolve('zh')
    await expect(result.localePreferencePromise).resolves.toBe('zh')
    expect(timer.snapshot().phases.locale).toBe(25)
  })

  it('isolates analyticsEnabled rejections and synchronous throws by falling back to false', async () => {
    const asyncFailure = await runConcurrentStartupChecks({
      authenticate: async () => 'cookie=ok',
      connectWelcome: async () => ({}),
      checkAnalyticsEnabled: async () => {
        throw new Error('analytics RPC timed out')
      },
    })
    expect(asyncFailure.analyticsEnabled).toBe(false)
    expect(asyncFailure.hostCookie).toBe('cookie=ok')

    const syncFailure = await runConcurrentStartupChecks({
      authenticate: async () => 'cookie=ok',
      connectWelcome: async () => ({}),
      checkAnalyticsEnabled: () => {
        throw new Error('sync analytics failure')
      },
    })
    expect(syncFailure.analyticsEnabled).toBe(false)
  })

  it('propagates fatal authenticate, welcome, and awaited locale failures without unhandled rejections', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      const welcomeGate = Promise.withResolvers<{ id: string }>()
      const checkAnalyticsEnabled = vi.fn(async () => true)
      const readLocalePreference = vi.fn(async () => 'en')

      await expect(runConcurrentStartupChecks({
        authenticate: async () => {
          throw new Error('Desktop Host authentication failed')
        },
        connectWelcome: () => welcomeGate.promise,
        checkAnalyticsEnabled,
        readLocalePreference,
      })).rejects.toThrow('Desktop Host authentication failed')

      // Resolving connectWelcome after authenticate already failed must not launch follow-up probes.
      welcomeGate.resolve({ id: 'late-welcome' })
      await flushMicrotasks()
      expect(checkAnalyticsEnabled).not.toHaveBeenCalled()
      expect(readLocalePreference).not.toHaveBeenCalled()

      // Rejecting connectWelcome while authenticate later rejects must not leak unhandledRejection.
      const lateAuthGate = Promise.withResolvers<string>()
      await expect(runConcurrentStartupChecks({
        authenticate: () => lateAuthGate.promise,
        connectWelcome: async () => {
          throw new Error('desktop welcome: Web authentication failed')
        },
        checkAnalyticsEnabled,
        readLocalePreference,
      })).rejects.toThrow('desktop welcome: Web authentication failed')
      lateAuthGate.reject(new Error('late auth failure'))
      await flushMicrotasks()

      // Awaited readLocalePreference failures propagate verbatim.
      await expect(runConcurrentStartupChecks({
        authenticate: async () => 'cookie=ok',
        connectWelcome: async () => ({}),
        checkAnalyticsEnabled: async () => true,
        readLocalePreference: async () => {
          throw new Error('desktop welcome: invalid locale preference')
        },
      })).rejects.toThrow('desktop welcome: invalid locale preference')

      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('honors pre-aborted and mid-flight AbortSignal without launching follow-up probes or leaking rejections', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      const preAborted = new AbortController()
      preAborted.abort(new Error('shutdown before checks'))
      const authenticate = vi.fn(async () => 'cookie=1')
      const connectWelcome = vi.fn(async () => ({}))

      await expect(runConcurrentStartupChecks({
        authenticate,
        connectWelcome,
        checkAnalyticsEnabled: async () => true,
        signal: preAborted.signal,
      })).rejects.toThrow('shutdown before checks')
      expect(authenticate).not.toHaveBeenCalled()
      expect(connectWelcome).not.toHaveBeenCalled()

      const controller = new AbortController()
      const authGate = Promise.withResolvers<string>()
      const welcomeGate = Promise.withResolvers<{ id: string }>()
      const checkAnalyticsEnabled = vi.fn(async () => true)
      const readLocalePreference = vi.fn(async () => 'zh')

      const running = runConcurrentStartupChecks({
        authenticate: () => authGate.promise,
        connectWelcome: () => welcomeGate.promise,
        checkAnalyticsEnabled,
        readLocalePreference,
        signal: controller.signal,
      })

      controller.abort('quit-requested')
      await expect(running).rejects.toThrow('quit-requested')

      welcomeGate.resolve({ id: 'late' })
      authGate.reject(new Error('late auth reject after abort'))
      await flushMicrotasks()

      expect(checkAnalyticsEnabled).not.toHaveBeenCalled()
      expect(readLocalePreference).not.toHaveBeenCalled()
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('formats deterministic non-negative StartupTimingReport lines without leaking sensitive data', async () => {
    let clock = 1000
    const timer = createStartupTimer({ now: () => clock })

    expect(timer.format()).toBe('desktop startup ready in 0ms')

    // Record out of canonical order and include invalid/negative values to verify clamping and canonical ordering.
    timer.record('locale', 14.6)
    timer.record('welcome', -12)
    timer.record('auth', Number.NaN)
    timer.record('host', 182.2)

    clock = 1235.4
    const report = timer.snapshot()
    expect(report).toEqual({
      totalMs: 235,
      phases: {
        host: 182,
        auth: 0,
        welcome: 0,
        locale: 15,
      },
    })
    expect(timer.format()).toBe('desktop startup ready in 235ms (host=182ms, auth=0ms, welcome=0ms, locale=15ms)')

    // Failed measured phases still record elapsed duration without exposing secrets from the thrown error.
    await expect(timer.measure('manifest', async () => {
      clock += 7.4
      throw new Error('http://127.0.0.1:3080/?token=super-secret-launch-token cookie=secret-session-cookie')
    })).rejects.toThrow('super-secret-launch-token')

    const formatted = timer.format()
    expect(formatted).toBe('desktop startup ready in 243ms (host=182ms, auth=0ms, welcome=0ms, locale=15ms, manifest=7ms)')
    expect(formatted).not.toContain('token')
    expect(formatted).not.toContain('cookie')
    expect(formatted).not.toContain('super-secret')
    expect(formatted).not.toContain('127.0.0.1')

    // Standalone formatter clamps non-finite/negative inputs deterministically.
    expect(formatStartupTimingReport({
      totalMs: Number.POSITIVE_INFINITY,
      phases: { host: -5, auth: 11.4, analytics: Number.NEGATIVE_INFINITY },
    })).toBe('desktop startup ready in 0ms (host=0ms, auth=11ms, analytics=0ms)')
  })
})
