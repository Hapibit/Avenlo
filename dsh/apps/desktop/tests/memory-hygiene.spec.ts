/** Unit tests for Desktop background low-memory hygiene controller. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_IDLE_TRIM_DELAY_MS,
  DesktopMemoryHygieneController,
  type DesktopHibernateReason,
  type DesktopMemoryHygieneHooks,
} from '../src/memory-hygiene.ts'

interface FakeWindowState {
  visible: boolean
  minimized: boolean
  destroyed: boolean
  readonly setBackgroundThrottling: ReturnType<typeof vi.fn<(allowed: boolean) => void>>
  readonly clearCodeCaches: ReturnType<typeof vi.fn<(options: { readonly urls?: string[] }) => Promise<void>>>
  readonly hooks: DesktopMemoryHygieneHooks
}

function createFakeWindowState(initial: Partial<Pick<FakeWindowState, 'visible' | 'minimized' | 'destroyed'>> = {}): FakeWindowState {
  const setBackgroundThrottling = vi.fn<(allowed: boolean) => void>()
  const clearCodeCaches = vi.fn<(options: { readonly urls?: string[] }) => Promise<void>>(async () => {})
  const state: FakeWindowState = {
    visible: initial.visible ?? true,
    minimized: initial.minimized ?? false,
    destroyed: initial.destroyed ?? false,
    setBackgroundThrottling,
    clearCodeCaches,
    hooks: {
      setBackgroundThrottling,
      clearCodeCaches,
      isVisible: () => state.visible,
      isMinimized: () => state.minimized,
      isDestroyed: () => state.destroyed,
    },
  }
  return state
}

describe('DesktopMemoryHygieneController', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('enables background throttling immediately, arms one unref-ed trim timer, and runs clearCodeCaches once per hide cycle', () => {
    const windowState = createFakeWindowState({ visible: false })
    const unrefSpy = vi.fn()
    const realSetTimeout = globalThis.setTimeout
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation((
      callback: () => void,
      timeout?: number,
    ): ReturnType<typeof setTimeout> => {
      const handle = realSetTimeout(callback, timeout)
      if (typeof handle === 'object' && 'unref' in handle && typeof handle.unref === 'function') {
        const originalUnref = handle.unref.bind(handle)
        handle.unref = () => {
          unrefSpy()
          return originalUnref()
        }
      }
      return handle
    })

    const controller = new DesktopMemoryHygieneController(windowState.hooks)
    controller.onHiddenOrMinimized()

    expect(windowState.setBackgroundThrottling).toHaveBeenCalledExactlyOnceWith(true)
    expect(setTimeoutSpy).toHaveBeenCalledTimes(1)
    expect(unrefSpy).toHaveBeenCalledTimes(1)
    expect(controller.hasPendingTrim).toBe(true)
    expect(controller.hasTrimmedCurrentCycle).toBe(false)

    // A second hide/minimize event in the same cycle must not arm another timer.
    windowState.minimized = true
    controller.onHiddenOrMinimized()
    expect(setTimeoutSpy).toHaveBeenCalledTimes(1)
    expect(windowState.setBackgroundThrottling).toHaveBeenCalledTimes(2)

    vi.advanceTimersByTime(DEFAULT_IDLE_TRIM_DELAY_MS - 1)
    expect(windowState.clearCodeCaches).not.toHaveBeenCalled()

    vi.advanceTimersByTime(1)
    expect(windowState.clearCodeCaches).toHaveBeenCalledExactlyOnceWith({})
    expect(controller.hasPendingTrim).toBe(false)
    expect(controller.hasTrimmedCurrentCycle).toBe(true)

    // Further hide events in the same hide cycle must not trim a second time.
    controller.onHiddenOrMinimized()
    vi.advanceTimersByTime(DEFAULT_IDLE_TRIM_DELAY_MS * 2)
    expect(windowState.clearCodeCaches).toHaveBeenCalledTimes(1)
    expect(setTimeoutSpy).toHaveBeenCalledTimes(1)
  })

  it('cancels pending trim when restored or shown before delay and arms fresh on the next hide cycle', () => {
    const windowState = createFakeWindowState({ visible: false })
    const controller = new DesktopMemoryHygieneController(windowState.hooks, { idleTrimDelayMs: 5_000 })

    controller.onHiddenOrMinimized()
    expect(controller.hasPendingTrim).toBe(true)

    vi.advanceTimersByTime(4_999)
    expect(windowState.clearCodeCaches).not.toHaveBeenCalled()

    windowState.visible = true
    controller.onRestoredOrShown()
    expect(controller.hasPendingTrim).toBe(false)
    expect(controller.hasTrimmedCurrentCycle).toBe(false)

    vi.advanceTimersByTime(10_000)
    expect(windowState.clearCodeCaches).not.toHaveBeenCalled()

    // Next hide cycle starts fresh and trims once.
    windowState.visible = false
    controller.onHiddenOrMinimized()
    vi.advanceTimersByTime(5_000)
    expect(windowState.clearCodeCaches).toHaveBeenCalledExactlyOnceWith({})

    // Restoring resets the cycle latch so a subsequent hide cycle can trim again.
    windowState.visible = true
    controller.onRestoredOrShown()
    windowState.minimized = true
    controller.onHiddenOrMinimized()
    vi.advanceTimersByTime(5_000)
    expect(windowState.clearCodeCaches).toHaveBeenCalledTimes(2)
  })

  it('skips trim when the window became visible and unminimized before the timer fires', () => {
    const windowState = createFakeWindowState({ visible: false, minimized: false })
    const controller = new DesktopMemoryHygieneController(windowState.hooks, { idleTrimDelayMs: 1_000 })

    controller.onHiddenOrMinimized()
    windowState.visible = true
    windowState.minimized = false

    vi.advanceTimersByTime(1_000)
    expect(windowState.clearCodeCaches).not.toHaveBeenCalled()
    expect(controller.hasTrimmedCurrentCycle).toBe(false)
  })

  it('never fires late callbacks after window destruction or controller dispose()', () => {
    const destroyedState = createFakeWindowState({ visible: false })
    const destroyedController = new DesktopMemoryHygieneController(destroyedState.hooks, { idleTrimDelayMs: 2_000 })

    destroyedController.onHiddenOrMinimized()
    destroyedState.destroyed = true
    vi.advanceTimersByTime(2_000)
    expect(destroyedState.clearCodeCaches).not.toHaveBeenCalled()

    // Subsequent calls while destroyed are no-ops.
    const throttlingCalls = destroyedState.setBackgroundThrottling.mock.calls.length
    destroyedController.onHiddenOrMinimized()
    expect(destroyedState.setBackgroundThrottling).toHaveBeenCalledTimes(throttlingCalls)

    const disposedState = createFakeWindowState({ visible: false })
    const disposedController = new DesktopMemoryHygieneController(disposedState.hooks, { idleTrimDelayMs: 2_000 })
    disposedController.onHiddenOrMinimized()
    expect(disposedController.hasPendingTrim).toBe(true)

    disposedController.dispose()
    expect(disposedController.isDisposed).toBe(true)
    expect(disposedController.hasPendingTrim).toBe(false)

    vi.advanceTimersByTime(5_000)
    expect(disposedState.clearCodeCaches).not.toHaveBeenCalled()

    const beforeNoop = disposedState.setBackgroundThrottling.mock.calls.length
    disposedController.onHiddenOrMinimized()
    disposedController.onRestoredOrShown()
    vi.advanceTimersByTime(5_000)
    expect(disposedState.setBackgroundThrottling).toHaveBeenCalledTimes(beforeNoop)
    expect(disposedState.clearCodeCaches).not.toHaveBeenCalled()
  })

  it('safely contains both async rejections and synchronous throws from clearCodeCaches', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      const asyncState = createFakeWindowState({ visible: false })
      asyncState.clearCodeCaches.mockRejectedValueOnce(new Error('session already closed'))
      const asyncController = new DesktopMemoryHygieneController(asyncState.hooks, { idleTrimDelayMs: 500 })

      asyncController.onHiddenOrMinimized()
      vi.advanceTimersByTime(500)
      await Promise.resolve()
      await Promise.resolve()
      expect(asyncState.clearCodeCaches).toHaveBeenCalledOnce()
      expect(unhandled).toEqual([])

      const syncState = createFakeWindowState({ visible: false })
      syncState.clearCodeCaches.mockImplementationOnce(() => {
        throw new Error('sync cache clear failure')
      })
      const syncController = new DesktopMemoryHygieneController(syncState.hooks, { idleTrimDelayMs: 500 })
      syncController.onHiddenOrMinimized()
      expect(() => vi.advanceTimersByTime(500)).not.toThrow()
      expect(syncState.clearCodeCaches).toHaveBeenCalledOnce()
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('rejects invalid idleTrimDelayMs values', () => {
    const windowState = createFakeWindowState()
    for (const invalid of [-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => new DesktopMemoryHygieneController(windowState.hooks, { idleTrimDelayMs: invalid }))
        .toThrow(RangeError)
    }
  })

  it('triggers hibernateHost on hide, idle trim, lock-screen, and suspend while deduplicating per hide cycle and containing errors', async () => {
    const windowState = createFakeWindowState({ visible: false })
    const hibernateReasons: string[] = []
    let throwNextHibernate = false
    let rejectNextHibernate = false
    const hooks: DesktopMemoryHygieneHooks = {
      ...windowState.hooks,
      hibernateHost: (reason) => {
        hibernateReasons.push(reason)
        if (throwNextHibernate) {
          throwNextHibernate = false
          throw new Error('sync hibernate failure')
        }
        if (rejectNextHibernate) {
          rejectNextHibernate = false
          return Promise.reject(new Error('async hibernate failure'))
        }
        return Promise.resolve()
      },
    }

    const unhandled: unknown[] = []
    const onUnhandled = (err: unknown): void => { unhandled.push(err) }
    process.on('unhandledRejection', onUnhandled)
    try {
      const controller = new DesktopMemoryHygieneController(hooks, { idleTrimDelayMs: 2_000 })

      // 1. Multiple hide events in one cycle fire 'hidden-or-minimized' only once, then 'idle' when trim timer fires.
      controller.onHiddenOrMinimized()
      controller.onHiddenOrMinimized()
      expect(hibernateReasons).toEqual(['hidden-or-minimized'])
      vi.advanceTimersByTime(2_000)
      expect(hibernateReasons).toEqual(['hidden-or-minimized', 'idle'])

      // 2. Restore resets cycle latch so next hide cycle triggers hibernateHost again.
      windowState.visible = true
      controller.onRestoredOrShown()
      windowState.visible = false
      throwNextHibernate = true
      expect(() => { controller.onHiddenOrMinimized() }).not.toThrow()
      expect(hibernateReasons).toEqual(['hidden-or-minimized', 'idle', 'hidden-or-minimized'])

      // 3. System power pause events immediately throttle and trigger lock-screen / suspend hibernation.
      rejectNextHibernate = true
      controller.onSystemPowerPause('lock-screen')
      await Promise.resolve()
      await Promise.resolve()
      controller.onSystemPowerPause('suspend')
      expect(hibernateReasons).toEqual([
        'hidden-or-minimized',
        'idle',
        'hidden-or-minimized',
        'lock-screen',
        'suspend',
      ])
      expect(windowState.setBackgroundThrottling).toHaveBeenLastCalledWith(true)
      expect(unhandled).toEqual([])

      // 4. Disposed controller ignores system power pause events.
      controller.dispose()
      controller.onSystemPowerPause('lock-screen')
      expect(hibernateReasons).toHaveLength(5)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('skips background throttling, host hibernation, and cache trimming while Skydive background work is active', () => {
    const windowState = createFakeWindowState()
    const hibernateReasons: DesktopHibernateReason[] = []
    let skydiveActive = true
    const controller = new DesktopMemoryHygieneController({
      ...windowState.hooks,
      isBackgroundWorkActive: () => skydiveActive,
      hibernateHost: (reason) => { hibernateReasons.push(reason) },
    }, { idleTrimDelayMs: 1_000 })

    // Minimizing main window while Skydive is active keeps WebRTC/DSP unthrottled and Host workers warm.
    windowState.minimized = true
    controller.onHiddenOrMinimized()
    expect(windowState.setBackgroundThrottling).toHaveBeenLastCalledWith(false)
    expect(hibernateReasons).toEqual([])
    expect(controller.hasPendingTrim).toBe(false)
    vi.advanceTimersByTime(10_000)
    expect(windowState.clearCodeCaches).not.toHaveBeenCalled()
    expect(hibernateReasons).toEqual([])

    // Once Skydive exits while main window is still minimized, normal background hygiene resumes automatically.
    skydiveActive = false
    controller.onBackgroundWorkStateChanged(false)
    expect(windowState.setBackgroundThrottling).toHaveBeenLastCalledWith(true)
    expect(hibernateReasons).toEqual(['hidden-or-minimized'])
    vi.advanceTimersByTime(1_000)
    expect(windowState.clearCodeCaches).toHaveBeenCalledTimes(1)
    expect(hibernateReasons).toEqual(['hidden-or-minimized', 'idle'])
  })
})
