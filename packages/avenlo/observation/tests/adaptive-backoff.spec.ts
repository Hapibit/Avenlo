import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  AmbientSenseMonitor,
  computeAdaptiveWatchDelayMs,
  WATCH_BACKOFF_CAP_FLOOR_MS,
  WATCH_BACKOFF_DEEP_STATIC_TICKS,
  WATCH_BACKOFF_STATIC_TICKS,
  WATCH_DIFF_POLL_MS,
  WATCH_THUMB_BYTES,
} from '../src/ambient-sense.ts'
import type { ObservationBackend, RawForegroundSenseSample } from '../src/types.ts'

const monitors: AmbientSenseMonitor[] = []

afterEach(() => {
  for (const monitor of monitors.splice(0)) {
    monitor.dispose()
  }
  vi.useRealTimers()
})

function makeSample(overrides: Partial<RawForegroundSenseSample> = {}): RawForegroundSenseSample {
  return {
    pid: 1001,
    processName: 'code.exe',
    title: 'workspace - VS Code',
    displayAffinity: 0,
    notificationState: 5,
    idleMs: 120,
    ...overrides,
  }
}

describe('computeAdaptiveWatchDelayMs', () => {
  it('returns baseIntervalMs while active and progresses smoothly 1x -> 2x -> 4x after static thresholds', () => {
    expect(WATCH_BACKOFF_STATIC_TICKS).toBe(5)
    expect(WATCH_BACKOFF_DEEP_STATIC_TICKS).toBe(10)
    expect(WATCH_BACKOFF_CAP_FLOOR_MS).toBe(10_000)

    expect(computeAdaptiveWatchDelayMs(WATCH_DIFF_POLL_MS, 0, false)).toBe(2_000)
    expect(computeAdaptiveWatchDelayMs(WATCH_DIFF_POLL_MS, 4, false)).toBe(2_000)
    expect(computeAdaptiveWatchDelayMs(WATCH_DIFF_POLL_MS, 5, false)).toBe(4_000)
    expect(computeAdaptiveWatchDelayMs(WATCH_DIFF_POLL_MS, 9, false)).toBe(4_000)
    expect(computeAdaptiveWatchDelayMs(WATCH_DIFF_POLL_MS, 10, false)).toBe(8_000)
    expect(computeAdaptiveWatchDelayMs(WATCH_DIFF_POLL_MS, 100, false)).toBe(8_000)
  })

  it('throttles immediately when paused and respects the Math.max(base * 4, 10_000) ceiling', () => {
    expect(computeAdaptiveWatchDelayMs(2_000, 0, true)).toBe(10_000)
    expect(computeAdaptiveWatchDelayMs(1_000, 0, true)).toBe(10_000)
    expect(computeAdaptiveWatchDelayMs(5_000, 0, true)).toBe(20_000)
    expect(computeAdaptiveWatchDelayMs(5_000, 10, false)).toBe(20_000)
    expect(computeAdaptiveWatchDelayMs(5_000, 999, false)).toBe(20_000)
  })

  it('handles disabled, negative, or non-finite inputs safely', () => {
    expect(computeAdaptiveWatchDelayMs(0, 0, false)).toBe(0)
    expect(computeAdaptiveWatchDelayMs(-500, 10, true)).toBe(0)
    expect(computeAdaptiveWatchDelayMs(Number.NaN, 0, false)).toBe(0)
    expect(computeAdaptiveWatchDelayMs(2_000, -5, false)).toBe(2_000)
  })
})

describe('AmbientSenseMonitor adaptive watch backoff scheduling', () => {
  it('backs off watch polling on static frames and snaps immediately back to baseIntervalMs on MAD spike, window change, captureWatchFrame, and pause/resume', async () => {
    vi.useFakeTimers()
    const sessionId = SessionId('adaptive-backoff-session')
    let thumbSeed = 20
    const callTimes: number[] = []
    let nowMs = 0

    const sampleWatchThumbnail = vi.fn(async ({ includeFrame }: { target?: string; includeFrame?: boolean }) => {
      if (!includeFrame) {
        callTimes.push(nowMs)
      }
      const luma = new Uint8Array(WATCH_THUMB_BYTES).fill(thumbSeed)
      return includeFrame
        ? { target: 'Code', luma64x36: luma, pngBytes: new Uint8Array([thumbSeed, 1, 2, 3]) }
        : { target: 'Code', luma64x36: luma }
    })

    const backend: ObservationBackend = {
      listWindows: async () => [],
      inspectScreen: async () => ({ target: 'Code', windows: [], elementsSummary: '' }),
      sampleWatchThumbnail,
    }

    const advance = async (ms: number): Promise<void> => {
      nowMs += ms
      await vi.advanceTimersByTimeAsync(ms)
    }

    const monitor = new AmbientSenseMonitor({
      pollIntervalMs: 0,
      watchPollIntervalMs: 1_000,
      now: () => nowMs,
      resolveBackend: () => backend,
      hasObserveConsent: (sid, target) => sid === sessionId && (target === undefined || target === 'Code'),
      activeConsentedTarget: () => ({ sessionId, target: 'Code' }),
    })
    monitors.push(monitor)

    monitor.setEnabled(true)
    monitor.ingestSample(makeSample())
    expect(monitor.currentWatchDelayMs()).toBe(1_000)

    // Tick 1 (t=1000): baseline frame captured (MAD = 1) -> active (0 static ticks).
    await advance(1_000)
    expect(callTimes).toEqual([1_000])
    expect(monitor.currentWatchDelayMs()).toBe(1_000)

    // Ticks 2..6 (5 consecutive static frames at 1s each) -> reaches 2x backoff (2_000ms).
    for (let step = 0; step < 5; step += 1) {
      await advance(1_000)
    }
    expect(callTimes).toEqual([1_000, 2_000, 3_000, 4_000, 5_000, 6_000])
    expect(monitor.currentWatchDelayMs()).toBe(2_000)

    // During 2x backoff, advancing 1_000ms does NOT fire; advancing another 1_000ms fires at t=8_000.
    await advance(1_000)
    expect(callTimes).toHaveLength(6)
    await advance(1_000)
    expect(callTimes.at(-1)).toBe(8_000)

    // 4 more static frames at 2_000ms each reach 10 total static ticks -> 4x backoff (4_000ms).
    for (let step = 0; step < 4; step += 1) {
      await advance(2_000)
    }
    expect(monitor.currentWatchDelayMs()).toBe(4_000)
    const callsBefore4x = callTimes.length
    await advance(3_000)
    expect(callTimes).toHaveLength(callsBefore4x)
    await advance(1_000)
    expect(callTimes).toHaveLength(callsBefore4x + 1)

    // 1. MAD spike snaps immediately back to 1_000ms on the next tick.
    thumbSeed = 220
    await advance(4_000)
    expect(monitor.currentWatchDelayMs()).toBe(1_000)
    const callsAfterSpike = callTimes.length
    await advance(1_000)
    expect(callTimes).toHaveLength(callsAfterSpike + 1)

    // Back off again to 2x (5 static frames: tick above was #1, 4 more reach 5).
    for (let step = 0; step < 4; step += 1) {
      await advance(1_000)
    }
    expect(monitor.currentWatchDelayMs()).toBe(2_000)

    // 2. Foreground window change snaps timer IMMEDIATELY back to 1_000ms.
    monitor.ingestSample(makeSample({ pid: 2002, processName: 'windowsterminal.exe', title: 'pwsh' }))
    expect(monitor.currentWatchDelayMs()).toBe(1_000)
    const callsAfterWindowSwitch = callTimes.length
    await advance(1_000)
    expect(callTimes).toHaveLength(callsAfterWindowSwitch + 1)

    // Back off again to 2x, then explicit captureWatchFrame snaps back to 1_000ms.
    for (let step = 0; step < 4; step += 1) {
      await advance(1_000)
    }
    expect(monitor.currentWatchDelayMs()).toBe(2_000)
    const frames = await monitor.captureWatchFrame({ sessionId, target: 'Code' })
    expect(frames.length).toBeGreaterThan(0)
    expect(monitor.currentWatchDelayMs()).toBe(1_000)
    const callsAfterManualCapture = callTimes.length
    await advance(1_000)
    expect(callTimes).toHaveLength(callsAfterManualCapture + 1)

    // 3. Pause (DND fullscreen) throttles to ceiling (10_000ms) and skips backend watch calls;
    //    resume snaps immediately back to 1_000ms.
    monitor.ingestSample(makeSample({ notificationState: 3 }))
    expect(monitor.current().paused).toBe(true)
    expect(monitor.currentWatchDelayMs()).toBe(10_000)
    const callsWhilePaused = callTimes.length
    await advance(9_000)
    expect(callTimes).toHaveLength(callsWhilePaused)

    monitor.ingestSample(makeSample({ pid: 3003, processName: 'code.exe', notificationState: 5 }))
    expect(monitor.current().paused).toBe(false)
    expect(monitor.currentWatchDelayMs()).toBe(1_000)
    await advance(1_000)
    expect(callTimes).toHaveLength(callsWhilePaused + 1)

    // 4. Dispose stops all pending timers cleanly with zero subsequent calls.
    const callsBeforeDispose = callTimes.length
    monitor.dispose()
    expect(monitor.currentWatchDelayMs()).toBe(0)
    await advance(60_000)
    expect(callTimes).toHaveLength(callsBeforeDispose)
  })
})
