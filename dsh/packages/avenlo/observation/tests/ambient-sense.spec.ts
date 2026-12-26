import { describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  AmbientSenseMonitor,
  classifyForegroundSample,
  computeLumaMadScore,
  WATCH_THUMB_BYTES,
} from '../src/ambient-sense.ts'
import type { ObservationBackend, RawForegroundSenseSample } from '../src/types.ts'

describe('ambient-sense L0 privacy and MAD buffer', () => {
  it('shields privacy vaults, sensitive titles, DisplayAffinity != 0, and fullscreen/meeting DND windows', () => {
    const base: RawForegroundSenseSample = {
      pid: 1234,
      processName: 'code.exe',
      title: 'pet-document.ts - VS Code',
      displayAffinity: 0,
      notificationState: 5,
      idleMs: 250,
    }
    expect(classifyForegroundSample(base).category).toBe('coding')

    expect(classifyForegroundSample({ ...base, processName: '1Password.exe', title: 'Vault' })).toMatchObject({
      category: 'blind',
      paused: true,
      pauseReason: 'privacy-vault',
    })
    expect(classifyForegroundSample({ ...base, processName: 'chrome.exe', title: '无痕浏览 - 招商银行网银登录' })).toMatchObject({
      category: 'blind',
      paused: true,
      pauseReason: 'privacy-title',
    })
    expect(classifyForegroundSample({ ...base, displayAffinity: 0x11 })).toMatchObject({
      category: 'blind',
      paused: true,
      pauseReason: 'display-affinity',
    })
    expect(classifyForegroundSample({ ...base, notificationState: 3 })).toMatchObject({
      category: 'dnd',
      paused: true,
      pauseReason: 'dnd-fullscreen',
    })
    expect(classifyForegroundSample({ ...base, processName: 'wemeetapp.exe', title: 'Weekly Sync' })).toMatchObject({
      category: 'meeting',
      paused: true,
      pauseReason: 'meeting',
    })
  })

  it('keeps L0 off by default, buffers 2 keyframes only on >=12% MAD with consent, and wipes <10ms on panic-silent', async () => {
    let thumbSeed = 10
    const sessionId = SessionId('sense-session')
    let consented = true
    const backend: ObservationBackend = {
      listWindows: async () => [],
      inspectScreen: async () => ({
        target: 'Code',
        windows: [],
        elementsSummary: '',
      }),
      performAction: async () => {
        throw new Error('read-only fixture')
      },
      sampleWatchThumbnail: vi.fn(async ({ includeFrame }) => {
        const luma = new Uint8Array(WATCH_THUMB_BYTES).fill(thumbSeed)
        if (!includeFrame) {
          return { target: 'Code', luma64x36: luma }
        }
        return { target: 'Code', luma64x36: luma, pngBytes: new Uint8Array([thumbSeed, 1, 2, 3]) }
      }),
    }

    const sessionB = SessionId('other-session')
    const monitor = new AmbientSenseMonitor({
      pollIntervalMs: 0,
      watchPollIntervalMs: 0,
      resolveBackend: () => backend,
      hasObserveConsent: (sid, target) => consented && sid === sessionId && (target === undefined || target === 'Code'),
      activeConsentedTarget: () => (consented ? { sessionId, target: 'Code' } : undefined),
    })
    void sessionB

    expect(monitor.isEnabled()).toBe(false)
    expect(monitor.current().paused).toBe(true)

    monitor.setEnabled(true)
    monitor.ingestSample({
      pid: 1234,
      processName: 'code.exe',
      title: 'index.ts',
      displayAffinity: 0,
      notificationState: 5,
      idleMs: 100,
    })

    // First sample captures initial baseline keyframe (`prev === undefined` -> MAD = 1),
    // second identical sample is <6% MAD so skipped without writing a duplicate frame.
    expect(await monitor.sampleWatchOnce()).toBe(true)
    expect(await monitor.sampleWatchOnce()).toBe(false)
    expect(monitor.peekWatchFrames(sessionId, 'Code')).toHaveLength(1)

    // Large visual jump (>=12% MAD) captures a 2nd keyframe; ring buffer remains capped at 2
    thumbSeed = 210
    expect(computeLumaMadScore(new Uint8Array(4).fill(10), new Uint8Array(4).fill(210))).toBeGreaterThan(0.5)
    expect(await monitor.sampleWatchOnce()).toBe(true)
    expect(monitor.peekWatchFrames(sessionId, 'Code')).toHaveLength(2)
    thumbSeed = 10
    expect(await monitor.sampleWatchOnce()).toBe(true)
    expect(monitor.peekWatchFrames(sessionId, 'Code')).toHaveLength(2)

    // Non-blind paused (meeting/fullscreen DND) wipes/blocks peekWatchFrames; per-frame consent blocks cross-session leak
    thumbSeed = 50
    expect(await monitor.sampleWatchOnce()).toBe(true)
    expect(monitor.peekWatchFrames(sessionId, 'Code')).toHaveLength(2)
    expect(monitor.peekWatchFrames(sessionB)).toHaveLength(0)

    monitor.ingestSample({
      pid: 1234,
      processName: 'wemeetapp.exe',
      title: 'Weekly Sync',
      displayAffinity: 0,
      notificationState: 5,
      idleMs: 100,
    })
    expect(monitor.current().paused).toBe(true)
    expect(monitor.peekWatchFrames(sessionId, 'Code')).toHaveLength(0)

    // Restore active coding and re-capture, then panic-silent wipes RAM buffer <10ms
    monitor.ingestSample({
      pid: 1234,
      processName: 'code.exe',
      title: 'index.ts',
      displayAffinity: 0,
      notificationState: 5,
      idleMs: 100,
    })
    thumbSeed = 190
    expect(await monitor.sampleWatchOnce()).toBe(true)

    const t0 = performance.now()
    monitor.onPanicSilent(true)
    expect(performance.now() - t0).toBeLessThan(10)
    expect(monitor.peekWatchFrames(sessionId, 'Code')).toHaveLength(0)
    expect(monitor.current().category).toBe('blind')
    expect(monitor.current().pauseReason).toBe('panic-silent')
    consented = false
    monitor.dispose()
  })

  it('drops in-flight sampleWatchOnce and captureWatchFrame pre-pause frames across pause and resume (Bug #6)', async () => {
    const sessionId = SessionId('sense-bug6')
    const firstDeferred = Promise.withResolvers<{ target: string; luma64x36: Uint8Array; pngBytes?: Uint8Array } | null>()
    const captureDeferred = Promise.withResolvers<{ target: string; luma64x36: Uint8Array; pngBytes?: Uint8Array } | null>()
    let mode: 'stale-sample' | 'stale-capture' | 'fresh' = 'stale-sample'
    const sampleWatchThumbnail = vi.fn(async ({ includeFrame }: { target?: string; includeFrame?: boolean }) => {
      if (mode === 'stale-sample') return firstDeferred.promise
      if (mode === 'stale-capture') return captureDeferred.promise
      return {
        target: 'Code',
        luma64x36: new Uint8Array(WATCH_THUMB_BYTES).fill(180),
        ...(includeFrame ? { pngBytes: new Uint8Array([9, 8, 7, 6]) } : {}),
      }
    })
    const backend: ObservationBackend = {
      listWindows: async () => [],
      inspectScreen: async () => ({ target: 'Code', windows: [], elementsSummary: '' }),
      performAction: async () => { throw new Error('read-only fixture') },
      sampleWatchThumbnail,
    }
    const monitor = new AmbientSenseMonitor({
      pollIntervalMs: 0,
      watchPollIntervalMs: 0,
      resolveBackend: () => backend,
      hasObserveConsent: (sid, target) => sid === sessionId && (target === undefined || target === 'Code'),
      activeConsentedTarget: () => ({ sessionId, target: 'Code' }),
    })

    monitor.setEnabled(true)
    const codingSample: RawForegroundSenseSample = {
      pid: 100,
      processName: 'code.exe',
      title: 'main.ts',
      displayAffinity: 0,
      notificationState: 5,
      idleMs: 100,
    }
    const meetingSample: RawForegroundSenseSample = {
      pid: 200,
      processName: 'wemeetapp.exe',
      title: 'Sync',
      displayAffinity: 0,
      notificationState: 5,
      idleMs: 100,
    }
    monitor.ingestSample(codingSample)

    // 1. Start sampleWatchOnce, pause -> resume before it resolves -> stale frame MUST be discarded
    const staleSamplePromise = monitor.sampleWatchOnce()
    monitor.ingestSample(meetingSample)
    expect(monitor.current().paused).toBe(true)
    monitor.ingestSample(codingSample)
    expect(monitor.current().paused).toBe(false)

    firstDeferred.resolve({
      target: 'Code',
      luma64x36: new Uint8Array(WATCH_THUMB_BYTES).fill(20),
      pngBytes: new Uint8Array([1, 2, 3, 4]),
    })
    await expect(staleSamplePromise).resolves.toBe(false)
    expect(monitor.peekWatchFrames(sessionId, 'Code')).toHaveLength(0)

    // 2. Start captureWatchFrame, pause -> resume before it resolves -> stale frame MUST be discarded
    mode = 'stale-capture'
    const staleCapturePromise = monitor.captureWatchFrame({ sessionId, target: 'Code' })
    monitor.ingestSample(meetingSample)
    monitor.ingestSample(codingSample)
    captureDeferred.resolve({
      target: 'Code',
      luma64x36: new Uint8Array(WATCH_THUMB_BYTES).fill(30),
      pngBytes: new Uint8Array([4, 5, 6, 7]),
    })
    await expect(staleCapturePromise).resolves.toEqual([])
    expect(monitor.peekWatchFrames(sessionId, 'Code')).toHaveLength(0)

    // 3. Fresh post-resume capture enters buffer normally
    mode = 'fresh'
    const freshFrames = await monitor.captureWatchFrame({ sessionId, target: 'Code' })
    expect(freshFrames).toHaveLength(1)
    expect(Array.from(freshFrames[0]?.pngBytes ?? [])).toEqual([9, 8, 7, 6])
    monitor.dispose()
  })
})
