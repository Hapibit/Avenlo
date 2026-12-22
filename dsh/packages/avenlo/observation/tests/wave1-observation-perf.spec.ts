import { createHash } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ObservationCaptureStore } from '../src/capture-store.ts'
import { normalizeObservationTarget, ObservationConsentManager } from '../src/consent.ts'
import { InFlightControlRedirector } from '../src/in-flight-redirect.ts'
import { SkydiveCapabilityService } from '../src/skydive-capability.ts'
import { captureFusedPostActionScreenshot, shouldEnableBatchStopOnNoChange } from '../src/skydive-fast-act.ts'
import { captureSkydiveInitialFrame } from '../src/skydive-initial-frame.ts'
import { SkydiveInputVerificationService } from '../src/skydive-input-verify.ts'
import { resolveSecurityWindowIdentity } from '../src/skydive-security.ts'
import { FAST_PATH_HARD_DEADLINE_MS } from '../src/skydive-fast-input.ts'
import { createSkydiveThreePlaneRuntime, tryExecuteSkydiveFastToolAction } from '../src/skydive-three-plane.ts'
import { ObservationStateRegistry } from '../src/state.ts'
import { isModelImageCapable } from '../src/tools-capture.ts'
import { parseObservationAction } from '../src/tools-schemas-parse.ts'
import { ObservationGuardStore } from '../src/tools-verify.ts'
import type { ObservationBackend, ObservedWindow } from '../src/types.ts'
import type { VirtualScreenBounds, Win32MouseFfi } from '../src/types-fast-control.ts'
import { loadWin32DesktopCaptureFfi } from '../src/win32-desktop-capture.ts'
import { decodeWin32KeyboardInput, tryDispatchWin32FastKeyAction, type Win32KeyboardFfi } from '../src/win32-fast-keyboard.ts'
import { executeFastMouseStep } from '../src/win32-fast-mouse.ts'
import { loadWin32RoiCaptureFfi } from '../src/win32-fast-roi-diff.ts'

const TINY_PNG_A = Uint8Array.from(
  Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63f8cfc0f01f00050001ff89993d1d0000000049454e44ae426082',
    'hex',
  ),
)
const TINY_PNG_B = Uint8Array.from(
  Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cfc00000040100019b1e4c0b0000000049454e44ae426082',
    'hex',
  ),
)

const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
  }
})

function createFakeKoffi(options: {
  readonly failBltOnCall?: number
  readonly failGetDIBitsOnCall?: number
}) {
  const counts = {
    createCompatibleDC: 0,
    createCompatibleBitmap: 0,
    deleteObject: 0,
    deleteDC: 0,
    releaseDC: 0,
    selectObject: 0,
    bitBlt: 0,
    stretchBlt: 0,
    getDIBits: 0,
    setStretchBltMode: 0,
  }
  const events: string[] = []
  let nextHandle = 10
  let bltCall = 0
  let dibCall = 0
  let activeSelectedBmp: number | null = null
  const oldBmpToken = 1

  const fakeUser32 = {
    func(name: string) {
      if (name === 'GetSystemMetrics') return (m: number) => (m === 0 || m === 78 ? 1920 : m === 1 || m === 79 ? 1080 : 0)
      if (name === 'GetDC') return () => nextHandle++
      if (name === 'ReleaseDC') return () => { counts.releaseDC += 1; return 1 }
      if (name === 'SetProcessDpiAwarenessContext') return () => 1
      return () => 0
    },
  }
  const fakeGdi32 = {
    func(name: string) {
      if (name === 'CreateCompatibleDC') return () => { counts.createCompatibleDC += 1; events.push('createDC'); return nextHandle++ }
      if (name === 'CreateCompatibleBitmap') return () => { counts.createCompatibleBitmap += 1; events.push('createBmp'); return nextHandle++ }
      if (name === 'DeleteObject') return () => { counts.deleteObject += 1; events.push('deleteObj'); return 1 }
      if (name === 'DeleteDC') return () => { counts.deleteDC += 1; events.push('deleteDC'); return 1 }
      if (name === 'SetStretchBltMode') return () => { counts.setStretchBltMode += 1; return 1 }
      if (name === 'SetBrushOrgEx') return () => 1
      if (name === 'SelectObject') {
        return (_dc: unknown, obj: unknown) => {
          counts.selectObject += 1
          const prev = activeSelectedBmp ?? oldBmpToken
          activeSelectedBmp = obj === oldBmpToken ? null : (typeof obj === 'number' ? obj : null)
          events.push(obj === oldBmpToken ? 'deselect' : 'select')
          return prev
        }
      }
      if (name === 'BitBlt') {
        return () => {
          counts.bitBlt += 1
          bltCall += 1
          events.push('bitBlt')
          return options.failBltOnCall === bltCall ? 0 : 1
        }
      }
      if (name === 'StretchBlt') {
        return () => {
          counts.stretchBlt += 1
          bltCall += 1
          events.push('stretchBlt')
          return options.failBltOnCall === bltCall ? 0 : 1
        }
      }
      if (name === 'GetDIBits') {
        return (_dc: unknown, _bmp: unknown, _start: number, lines: number, out: Uint8Array) => {
          counts.getDIBits += 1
          dibCall += 1
          events.push(activeSelectedBmp === null ? 'getDIBits:deselected' : 'getDIBits:selected')
          if (options.failGetDIBitsOnCall === dibCall) return 0
          out.fill(42)
          return lines
        }
      }
      return () => 0
    },
  }
  return {
    counts,
    events,
    directRequire: (id: string) => {
      if (id !== 'koffi') throw new Error(`unexpected require: ${id}`)
      return {
        load: (dll: string) => (dll === 'user32.dll' ? fakeUser32 : fakeGdi32),
      }
    },
  }
}

describe('Wave 1 observation hot-path optimizations', () => {
  it('caches and backfills screenshot sha256 and skips redundant background security UI scans when covered', async () => {
    const sid = SessionId('wave1-sha256')
    const expectedA = createHash('sha256').update(TINY_PNG_A).digest('hex')
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    ctx.provide('attachments', {
      saveImage: async () => ({
        attachmentId: AttachmentId('w1-att-1'),
        mediaType: 'image/png' as const,
        bytes: TINY_PNG_A.byteLength,
        width: 1,
        height: 1,
      }),
    })

    const store = new ObservationCaptureStore()
    const guardStore = new ObservationGuardStore()
    const win: ObservedWindow = { id: 10, processName: 'app.exe', title: 'App', windowId: '100', isForeground: true }
    let uiTreeInspectCalls = 0
    const backend: ObservationBackend = {
      listWindows: async () => [win],
      inspectScreen: async (req) => {
        if (req.includeUiTree) uiTreeInspectCalls += 1
        return {
          target: req.target ?? 'screen',
          windows: [win],
          activeWindow: win,
          screenshotPng: TINY_PNG_A,
          captureGeometry: {
            captureLeft: 0,
            captureTop: 0,
            cropWidth: 1,
            cropHeight: 1,
            outputWidth: 1,
            outputHeight: 1,
            capturedAt: new Date().toISOString(),
            pid: win.id,
            hwnd: 100,
          },
        }
      },
      performAction: async action => ({ performed: action.kind }),
    }

    const targetKey = normalizeObservationTarget('screen').key
    const winId = resolveSecurityWindowIdentity({ captureStore: store, sessionId: sid, targetKey, targetLabel: 'screen', observedWindow: win })
    guardStore.markSecurityUiScanned(sid, targetKey, winId)

    const outcome = await captureFusedPostActionScreenshot({
      ctx,
      startedAt: performance.now(),
      sessionId: sid,
      backend,
      captureStore: store,
      guardStore,
      skydive: true,
      targetLabel: 'screen',
      actionKind: 'click',
      mode: 'standard',
      settleMs: 0,
      signal: new AbortController().signal,
    })
    expect(outcome.postSha256).toBe(expectedA)
    expect(store.getLastScreenshot(sid)?.sha256).toBe(expectedA)
    await new Promise(resolve => setTimeout(resolve, 10))
    // One parallel fetchSkydiveElements call runs alongside the fused 'screen' capture; zero background security UI scans.
    expect(uiTreeInspectCalls).toBe(1)

    // Backfill sha256 without copying the underlying buffer when an older entry omitted it.
    const legacyStore = new ObservationCaptureStore()
    legacyStore.setLastScreenshot(sid, { png: TINY_PNG_B, targetKey: 'screen', expiresAt: Date.now() + 60_000 })
    const beforeEntry = legacyStore.getLastScreenshot(sid)
    const verify = new SkydiveInputVerificationService({
      ctx,
      resolveBackend: () => backend,
      getCaptureStore: () => legacyStore,
      getGuardStore: () => guardStore,
    })
    const res = await verify.schedule({
      requestId: 'w1-backfill',
      sessionId: sid,
      targetLabel: 'screen',
      actionKind: 'click',
      deliveredAt: performance.now(),
      settleMs: 0,
      fusedScreenshotMode: 'standard',
      signal: new AbortController().signal,
    }).promise
    expect(res).toMatchObject({ status: 'verified', changed: true })
    const afterEntry = legacyStore.getLastScreenshot(sid)
    expect(afterEntry?.sha256).toBe(expectedA)
    expect(beforeEntry?.png.byteLength).toBe(TINY_PNG_B.byteLength)

    // Verify direct backfill preserves the exact png buffer instance when verification runs on the same frame.
    const samePngStore = new ObservationCaptureStore()
    samePngStore.setLastScreenshot(sid, { png: TINY_PNG_A, targetKey: 'screen', expiresAt: Date.now() + 60_000 })
    const sameBefore = samePngStore.getLastScreenshot(sid)
    const verifySame = new SkydiveInputVerificationService({
      ctx,
      resolveBackend: () => ({ ...backend, inspectScreen: async () => ({ target: 'screen', windows: [win], activeWindow: win }) }),
      getCaptureStore: () => samePngStore,
      getGuardStore: () => guardStore,
    })
    await verifySame.schedule({
      requestId: 'w1-backfill-same',
      sessionId: sid,
      targetLabel: 'screen',
      actionKind: 'click',
      deliveredAt: performance.now(),
      settleMs: 0,
      signal: new AbortController().signal,
    }).promise
    const sameAfter = samePngStore.getLastScreenshot(sid)
    expect(sameAfter?.png).toBe(sameBefore?.png)
    expect(sameAfter?.sha256).toBe(expectedA)
  })

  it('caches isModelImageCapable per llm instance and (provider, model) without caching errors', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    let calls = 0
    let shouldFail = false
    const llm = {
      resolveModelInfo: async (_provider: string, model: string) => {
        calls += 1
        if (shouldFail) throw new Error('transient')
        return { inputModalities: model.includes('vision') ? ['text', 'image'] : ['text'] }
      },
    }
    ctx.provide('llm', llm)
    const makeAgent = (provider: string, model: string) => ({
      options: { provider, model },
      session: { requestHeader: () => undefined },
    } as Agent)
    const signal = new AbortController().signal

    expect(await isModelImageCapable(ctx, makeAgent('p1', 'vision-1'), signal)).toBe(true)
    expect(await isModelImageCapable(ctx, makeAgent('p1', 'vision-1'), signal)).toBe(true)
    expect(calls).toBe(1)

    expect(await isModelImageCapable(ctx, makeAgent('p1', 'text-1'), signal)).toBe(false)
    expect(await isModelImageCapable(ctx, makeAgent('p1', 'text-1'), signal)).toBe(false)
    expect(calls).toBe(2)

    shouldFail = true
    expect(await isModelImageCapable(ctx, makeAgent('p1', 'flaky-vision'), signal)).toBe(false)
    expect(calls).toBe(3)
    shouldFail = false
    expect(await isModelImageCapable(ctx, makeAgent('p1', 'flaky-vision'), signal)).toBe(true)
    expect(calls).toBe(4)

    // Distinct llm service instance does not share cache entries.
    const ctx2 = new Context()
    cleanups.push(() => ctx2.fiber.dispose())
    let calls2 = 0
    ctx2.provide('llm', {
      resolveModelInfo: async () => {
        calls2 += 1
        return { inputModalities: ['text'] }
      },
    })
    expect(await isModelImageCapable(ctx2, makeAgent('p1', 'vision-1'), signal)).toBe(false)
    expect(calls2).toBe(1)
  })

  it('deduplicates the 45ms settle timer between diff probe and fused capture', async () => {
    vi.useFakeTimers()
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    ctx.provide('attachments', {
      saveImage: async () => ({
        attachmentId: AttachmentId('w1-settle'),
        mediaType: 'image/png' as const,
        bytes: TINY_PNG_A.byteLength,
        width: 1,
        height: 1,
      }),
    })
    const sid = SessionId('wave1-settle')
    const store = new ObservationCaptureStore()
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    const backend: ObservationBackend = {
      listWindows: async () => [],
      sampleWatchThumbnail: async () => ({ target: 'screen', luma64x36: new Uint8Array(64 * 36) }),
      inspectScreen: async req => ({
        target: req.target ?? 'screen',
        screenshotPng: TINY_PNG_A,
        captureGeometry: {
          captureLeft: 0,
          captureTop: 0,
          cropWidth: 1,
          cropHeight: 1,
          outputWidth: 1,
          outputHeight: 1,
          capturedAt: new Date().toISOString(),
        },
      }),
      performAction: async action => ({ performed: action.kind }),
    }
    const verify = new SkydiveInputVerificationService({
      ctx,
      resolveBackend: () => backend,
      getCaptureStore: () => store,
      getGuardStore: () => undefined,
      now: () => performance.now(),
    })

    const promise = verify.schedule({
      requestId: 'w1-shared-settle',
      sessionId: sid,
      targetLabel: 'screen',
      actionKind: 'click',
      deliveredAt: performance.now(),
      baseline: { luma: new Uint8Array(64 * 36) },
      settleMs: 45,
      fusedScreenshotMode: 'standard',
      signal: new AbortController().signal,
    }).promise

    await vi.runAllTimersAsync()
    const outcome = await promise
    expect(outcome.status).toBe('verified')
    const settle45Calls = timeoutSpy.mock.calls.filter(([, delay]) => delay === 45)
    expect(settle45Calls).toHaveLength(1)
  })

  it('wires rearmAfterMutation on scene change and cancels pending timers on invalidate/dispose', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    const sid = SessionId('wave1-rearm')
    const win: ObservedWindow = { id: 77, processName: 'app.exe', title: 'App', windowId: '770', isForeground: true }
    const fakeAgent = { id: sid, session: { id: sid, status: 'running', isSubagent: false }, ctx }
    ctx.provide('agents', { get: (id: SessionId) => (id === sid ? fakeAgent : undefined), roots: () => [fakeAgent] } as never)
    ctx.provide('avenloSkydiveTurns', new Set<SessionId>([sid]))
    const consent = new ObservationConsentManager(ctx, { canControl: () => true })
    const states = new ObservationStateRegistry(ctx)
    const captureStore = new ObservationCaptureStore()
    const guardStore = new ObservationGuardStore()
    const redirector = new InFlightControlRedirector()
    const ctrl = new AbortController()
    let bgScanCalls = 0
    const backend: ObservationBackend = {
      listWindows: async () => [win],
      inspectScreen: async (req) => {
        if (req.includeUiTree) bgScanCalls += 1
        return {
          target: req.target ?? 'app',
          windows: [win],
          activeWindow: win,
          uiTree: {
            windowTitle: win.title,
            processName: win.processName,
            pid: win.id,
            windowId: win.windowId ?? '770',
            coordinateSpace: 'screen',
            truncated: false,
            visitedCount: 1,
            elapsedMs: 1,
            elements: [],
          },
        }
      },
      performAction: async action => ({ performed: action.kind }),
    }
    const runtime = createSkydiveThreePlaneRuntime({
      ctx,
      consent,
      states,
      redirector,
      resolveBackend: () => backend,
      getCaptureStore: () => captureStore,
      getGuardStore: () => guardStore,
      getOcrProvider: () => undefined,
      getUiRemote: () => ({
        getActiveTakeoverLease: () => ({ leaseId: 'lease-w1', armed: true, required: true, listenersConnected: true }),
        beginCoDriveSession: () => {},
        subscribeTakeoverChanges: () => () => {},
      } as never),
      isHeld: () => false,
      isUnavailable: () => false,
      publishCoDrive: () => {},
      snapLiveVision: () => {},
      signal: ctrl.signal,
    })
    cleanups.push(() => { runtime.dispose() })
    cleanups.push(() => states.dispose())

    await consent.authorize(fakeAgent as never, 'observe', 'app', ctrl.signal)
    await consent.authorize(fakeAgent as never, 'control', 'app', ctrl.signal)
    captureStore.mergeLastWindows(sid, [win], win)
    const targetKey = normalizeObservationTarget('app').key
    const winId = resolveSecurityWindowIdentity({ captureStore, sessionId: sid, targetKey, targetLabel: 'app', observedWindow: win })
    guardStore.markSecurityUiScanned(sid, targetKey, winId)
    expect(runtime.capabilities.prepare(sid, { targetLabel: 'app' })).toBeDefined()

    // Direct rearmAfterMutation cancelled by invalidate() must never scan.
    const capSvc = new SkydiveCapabilityService({
      consent,
      states,
      getCaptureStore: () => captureStore,
      getGuardStore: () => guardStore,
      resolveBackend: () => backend,
      getTakeoverLease: () => ({ leaseId: 'lease-w1', armed: true, required: true, listenersConnected: true }),
      isHeld: () => false,
      isUnavailable: () => false,
      signal: ctrl.signal,
    })
    capSvc.rearmAfterMutation(sid, 'app')
    capSvc.invalidate(sid)
    await new Promise(resolve => setTimeout(resolve, 15))
    expect(bgScanCalls).toBe(0)

    capSvc.rearmAfterMutation(sid, 'app')
    capSvc.dispose()
    await new Promise(resolve => setTimeout(resolve, 15))
    expect(bgScanCalls).toBe(0)

    // Scene change via verification triggers rearmAfterMutation and re-arms capability after background scan.
    const spyRearm = vi.spyOn(runtime.capabilities, 'rearmAfterMutation')
    const res = await runtime.verification.schedule({
      requestId: 'w1-scene',
      sessionId: sid,
      targetLabel: 'app',
      actionKind: 'click',
      deliveredAt: performance.now(),
      baseline: { luma: new Uint8Array(64 * 36).fill(0) },
      signal: ctrl.signal,
    }).promise
    expect(res.status).toBe('unknown')
    expect(spyRearm).not.toHaveBeenCalled()

    const changedBackend: ObservationBackend = {
      ...backend,
      sampleWatchThumbnail: async () => ({ target: 'app', luma64x36: new Uint8Array(64 * 36).fill(255) }),
    }
    const runtimeChanged = createSkydiveThreePlaneRuntime({
      ctx,
      consent,
      states,
      redirector,
      resolveBackend: () => changedBackend,
      getCaptureStore: () => captureStore,
      getGuardStore: () => guardStore,
      getOcrProvider: () => undefined,
      getUiRemote: () => ({
        getActiveTakeoverLease: () => ({ leaseId: 'lease-w1', armed: true, required: true, listenersConnected: true }),
        beginCoDriveSession: () => {},
        subscribeTakeoverChanges: () => () => {},
      } as never),
      isHeld: () => false,
      isUnavailable: () => false,
      publishCoDrive: () => {},
      snapLiveVision: () => {},
      skipSecurityUiCoverage: false,
      signal: ctrl.signal,
    })
    cleanups.push(() => { runtimeChanged.dispose() })
    expect(runtimeChanged.capabilities.prepare(sid, { targetLabel: 'app' })).toBeDefined()
    const rearmSpy2 = vi.spyOn(runtimeChanged.capabilities, 'rearmAfterMutation')
    const changedOutcome = await runtimeChanged.verification.schedule({
      requestId: 'w1-scene-changed',
      sessionId: sid,
      targetLabel: 'app',
      actionKind: 'click',
      deliveredAt: performance.now(),
      baseline: { luma: new Uint8Array(64 * 36).fill(0) },
      signal: ctrl.signal,
    }).promise
    expect(changedOutcome).toMatchObject({ status: 'verified', changed: true })
    expect(rearmSpy2).toHaveBeenCalledWith(sid, 'app')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(bgScanCalls).toBe(1)
    expect(runtimeChanged.capabilities.get(sid)).toBeDefined()
  })

  it('coalesces redundant GetCursorPos/GetAsyncKeyState polls on instant clicks and tightens timed key dwell', async () => {
    const bounds: VirtualScreenBounds = { left: 0, top: 0, width: 1920, height: 1080 }
    let cursorPosCalls = 0
    let keyStateCalls = 0
    const ffiNoSetCursor: Win32MouseFfi = {
      pointerSize: 8,
      getVirtualScreenBounds: () => bounds,
      getCursorPos: () => { cursorPosCalls += 1; return { x: 100, y: 100 } },
      getAsyncKeyState: () => { keyStateCalls += 1; return 0 },
      sendInput: count => count,
    }
    await executeFastMouseStep({ kind: 'click', x: 500, y: 400 }, ffiNoSetCursor, { speedProfile: 'instant' })
    expect(cursorPosCalls).toBe(1)
    // Duplicate worker-side GetAsyncKeyState(VK_ESCAPE) polling removed (owned by desktop WM_INPUT lease).
    expect(keyStateCalls).toBe(0)

    let cursorCallsWithSet = 0
    let keyCallsWithSet = 0
    let cur = { x: 100, y: 100 }
    const sleeps: number[] = []
    const ffiWithSetCursor: Win32MouseFfi = {
      pointerSize: 8,
      getVirtualScreenBounds: () => bounds,
      getCursorPos: () => { cursorCallsWithSet += 1; return { ...cur } },
      setCursorPos: (x, y) => { cur = { x, y }; return true },
      getAsyncKeyState: () => { keyCallsWithSet += 1; return 0 },
      sendInput: count => count,
    }
    await executeFastMouseStep(
      { kind: 'click', x: 500, y: 400 },
      ffiWithSetCursor,
      { speedProfile: 'instant', sleepMs: async (ms) => { sleeps.push(ms) } },
    )
    expect(sleeps).toEqual([6, 12])
    // Entry (1) + post-SetCursorPos snap verify (1) + postMoveSafety (1) + postUpSafety (1) = 4 (down from 7).
    expect(cursorCallsWithSet).toBe(4)
    expect(keyCallsWithSet).toBe(0)

    // Timed keyboard single key uses 4ms dwell and chord uses 8ms dwell with separate down/up packets.
    vi.useFakeTimers()
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    const packets: Array<ReturnType<typeof decodeWin32KeyboardInput>[]> = []
    const keyFfi: Win32KeyboardFfi = {
      pointerSize: 8,
      mapVirtualKey: () => 0x1e,
      sendInput: (count, buf) => {
        packets.push(Array.from({ length: count }, (_, idx) => decodeWin32KeyboardInput(buf, idx, 8)))
        return count
      },
    }
    const singlePromise = tryDispatchWin32FastKeyAction('press_key', { key: 'ArrowLeft' }, keyFfi)
    await vi.runAllTimersAsync()
    expect(await singlePromise).toMatchObject({ performed: 'press_key', fastKeyboard: true })
    expect(packets).toHaveLength(2)
    expect(timeoutSpy.mock.calls.some(([, delay]) => delay === 4)).toBe(true)

    timeoutSpy.mockClear()
    packets.length = 0
    const chordPromise = tryDispatchWin32FastKeyAction('hotkey', { keys: ['Ctrl', 'Z'] }, keyFfi)
    await vi.runAllTimersAsync()
    expect(await chordPromise).toMatchObject({ performed: 'hotkey', fastKeyboard: true })
    expect(packets).toHaveLength(2)
    expect(timeoutSpy.mock.calls.some(([, delay]) => delay === 8)).toBe(true)
  })

  it('reuses GDI scratch DC/bitmap across identical sizes, resizes cleanly, and resets on failure', () => {
    if (process.platform !== 'win32') return

    const roiKoffi = createFakeKoffi({ failBltOnCall: 4 })
    const roiFfi = loadWin32RoiCaptureFfi({ directRequire: roiKoffi.directRequire, startDir: process.cwd() })
    expect(roiFfi).not.toBeNull()
    expect(roiFfi?.captureRegionBgra({ left: 0, top: 0, width: 128, height: 128 })).not.toBeNull()
    expect(roiFfi?.captureRegionBgra({ left: 10, top: 10, width: 128, height: 128 })).not.toBeNull()
    expect(roiKoffi.counts.createCompatibleDC).toBe(1)
    expect(roiKoffi.counts.createCompatibleBitmap).toBe(1)
    expect(roiKoffi.counts.releaseDC).toBe(2)
    expect(roiKoffi.events.filter(ev => ev === 'getDIBits:selected')).toHaveLength(0)

    // Resize deletes previous handles and allocates once for new size.
    expect(roiFfi?.captureRegionBgra({ left: 0, top: 0, width: 64, height: 64 })).not.toBeNull()
    expect(roiKoffi.counts.deleteObject).toBe(1)
    expect(roiKoffi.counts.deleteDC).toBe(1)
    expect(roiKoffi.counts.createCompatibleDC).toBe(2)
    expect(roiKoffi.counts.createCompatibleBitmap).toBe(2)

    // BitBlt failure on call 4 cleans up scratch handles, and call 5 recovers with fresh handles.
    expect(roiFfi?.captureRegionBgra({ left: 0, top: 0, width: 64, height: 64 })).toBeNull()
    expect(roiKoffi.counts.deleteObject).toBe(2)
    expect(roiKoffi.counts.deleteDC).toBe(2)
    expect(roiFfi?.captureRegionBgra({ left: 0, top: 0, width: 64, height: 64 })).not.toBeNull()
    expect(roiKoffi.counts.createCompatibleDC).toBe(3)
    expect(roiKoffi.counts.createCompatibleBitmap).toBe(3)
    expect(roiKoffi.counts.releaseDC).toBe(5)

    const deskKoffi = createFakeKoffi({ failGetDIBitsOnCall: 3 })
    const deskFfi = loadWin32DesktopCaptureFfi({ directRequire: deskKoffi.directRequire, startDir: process.cwd() })
    expect(deskFfi).not.toBeNull()
    expect(deskFfi?.captureScaledBgra({ left: 0, top: 0, width: 1920, height: 1080 }, 640, 360)).not.toBeNull()
    expect(deskFfi?.captureScaledBgra({ left: 0, top: 0, width: 1920, height: 1080 }, 640, 360)).not.toBeNull()
    expect(deskKoffi.counts.createCompatibleDC).toBe(1)
    expect(deskKoffi.counts.setStretchBltMode).toBe(1)
    expect(deskKoffi.counts.releaseDC).toBe(2)
    expect(deskKoffi.events.filter(ev => ev === 'getDIBits:selected')).toHaveLength(0)

    expect(deskFfi?.captureScaledBgra({ left: 0, top: 0, width: 1920, height: 1080 }, 640, 360)).toBeNull()
    expect(deskKoffi.counts.deleteObject).toBe(1)
    expect(deskKoffi.counts.deleteDC).toBe(1)
    expect(deskFfi?.captureScaledBgra({ left: 0, top: 0, width: 1920, height: 1080 }, 640, 360)).not.toBeNull()
    expect(deskKoffi.counts.createCompatibleDC).toBe(2)
    expect(deskKoffi.counts.releaseDC).toBe(4)
  })

  it('tolerates redundant coordinate_space, inherits batch space, scopes press_key early-stop, filters garbled OCR, and keeps running-turn geometry', async () => {
    expect(parseObservationAction({ action: 'hotkey', keys: ['Ctrl', 'a'], coordinate_space: 'image' }, 'screen'))
      .toEqual({ kind: 'hotkey', target: 'screen', keys: ['Ctrl', 'a'] })
    expect(parseObservationAction({ action: 'type_text', text: '古文杰', coordinate_space: 'image' }, 'screen'))
      .toEqual({ kind: 'type_text', target: 'screen', text: '古文杰' })
    const batch = parseObservationAction({
      action: 'batch',
      coordinate_space: 'image',
      steps: [
        { action: 'click', x: 10, y: 20 },
        { action: 'scroll', delta_y: -3 },
        { action: 'type_text', text: 'hi' },
      ],
    }, 'screen')
    expect(batch).toEqual({
      kind: 'batch',
      target: 'screen',
      steps: [
        { kind: 'click', target: 'screen', x: 10, y: 20, button: 'left', coordinateSpace: 'image' },
        { kind: 'scroll', target: 'screen', deltaY: -3 },
        { kind: 'type_text', target: 'screen', text: 'hi' },
      ],
    })
    expect(() => parseObservationAction({ action: 'invoke_element', automationId: 'ok', coordinate_space: 'image' }, 'Code'))
      .toThrow(/不支持 image 坐标系/)

    expect(shouldEnableBatchStopOnNoChange(undefined, true, [
      { kind: 'press_key', target: 'screen', key: 'g' },
      { kind: 'press_key', target: 'screen', key: 'w' },
      { kind: 'press_key', target: 'screen', key: 'j' },
    ])).toBe(false)
    expect(shouldEnableBatchStopOnNoChange(undefined, true, [
      { kind: 'press_key', target: 'screen', key: 'ArrowLeft' },
      { kind: 'press_key', target: 'screen', key: 'ArrowUp' },
    ])).toBe(false)
    expect(shouldEnableBatchStopOnNoChange(true, true, [
      { kind: 'press_key', target: 'screen', key: ' ' },
      { kind: 'press_key', target: 'screen', key: ' ' },
    ])).toBe(true)

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    const sid = SessionId('keep-running-geo')
    const cruiseGeo = {
      captureLeft: 0, captureTop: 0, cropWidth: 2560, cropHeight: 1440,
      outputWidth: 896, outputHeight: 504, capturedAt: new Date().toISOString(),
    }
    const initGeo = {
      captureLeft: 0, captureTop: 0, cropWidth: 2560, cropHeight: 1440,
      outputWidth: 1280, outputHeight: 720, capturedAt: new Date().toISOString(),
    }
    const store = new ObservationCaptureStore()
    store.setTargetGeometry(sid, 'screen', cruiseGeo)
    const fakeAgent = { id: sid, status: 'running', session: { id: sid, status: 'running', isSubagent: false }, ctx }
    ctx.provide('agents', { get: (id: SessionId) => (id === sid ? fakeAgent : undefined), roots: () => [fakeAgent] } as never)
    ctx.provide('attachments', {
      saveImage: async () => ({ attachmentId: AttachmentId('sha256:' + 'a'.repeat(64)), mediaType: 'image/png', width: 1280, height: 720, bytes: TINY_PNG_A.byteLength }),
    } as never)
    ctx.provide('llm', { resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }) } as never)
    const consent = new ObservationConsentManager(ctx, { canControl: () => true })
    const states = new ObservationStateRegistry(ctx)
    cleanups.push(() => states.dispose())
    const initialRes = await captureSkydiveInitialFrame({
      ctx, consent, states, signal: new AbortController().signal,
      resolveBackend: () => ({
        listWindows: async () => [],
        inspectScreen: async () => ({ target: 'screen', screenshotPng: TINY_PNG_A, captureGeometry: initGeo }),
        performAction: async () => ({ performed: 'noop' }),
      }),
      getCaptureStore: () => store,
      getGuardStore: () => new ObservationGuardStore(),
      getOcrProvider: () => undefined,
      isPanicSilent: () => false,
      isPrivacyPaused: () => false,
      isSkydiveControlEnabled: () => true,
    }, sid)
    expect(initialRes).toBeUndefined()
    expect(store.getGeometry(sid, 'screen')).toEqual(cruiseGeo)
    expect(store.getLastScreenshot(sid)).toBeUndefined()
  })

  it('invalidates stale screen uiTree on non-screen fused frame and forwards fast-path resolvedElementId + extended deadlines', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    ctx.provide('attachments', {
      saveImage: async () => ({
        attachmentId: AttachmentId('w1-fused-named'),
        mediaType: 'image/png' as const,
        bytes: TINY_PNG_A.byteLength,
        width: 1,
        height: 1,
      }),
    })
    const sid = SessionId('wave1-named-invalidate')
    const store = new ObservationCaptureStore()
    const chromeWin: ObservedWindow = { id: 50, processName: 'chrome.exe', title: 'Chrome', windowId: '500', isForeground: true }
    store.setSessionUiTree(sid, 'screen', 'screen', {
      windowTitle: 'Chrome',
      processName: 'chrome.exe',
      pid: 50,
      windowId: '500',
      coordinateSpace: 'screen',
      truncated: false,
      visitedCount: 1,
      elapsedMs: 1,
      elements: [{ id: 'e1', role: 'Button', name: 'Old', bounds: { x: 0, y: 0, w: 40, h: 20 }, enabled: true }],
    })
    await captureFusedPostActionScreenshot({
      ctx,
      startedAt: performance.now(),
      sessionId: sid,
      backend: {
        listWindows: async () => [chromeWin],
        inspectScreen: async req => ({
          target: req.target ?? 'Chrome',
          windows: [chromeWin],
          activeWindow: chromeWin,
          screenshotPng: TINY_PNG_A,
          captureGeometry: {
            captureLeft: 0, captureTop: 0, cropWidth: 1, cropHeight: 1, outputWidth: 1, outputHeight: 1,
            capturedAt: new Date().toISOString(), pid: 50, hwnd: 500,
          },
        }),
      },
      captureStore: store,
      skydive: true,
      targetLabel: 'Chrome',
      actionKind: 'click',
      mode: 'standard',
      settleMs: 0,
      signal: new AbortController().signal,
    })
    expect(store.getUiTree(sid)).toBeUndefined()

    // Fast-path parity: resolvedElementId forwarded and keyboard/double_click get FAST_PATH_HARD_DEADLINE_MS + 80.
    const fakeAgent = { id: sid, session: { id: sid, status: 'running', isSubagent: false }, ctx }
    ctx.provide('agents', { get: (id: SessionId) => (id === sid ? fakeAgent : undefined), roots: () => [fakeAgent] } as never)
    ctx.provide('avenloSkydiveTurns', new Set<SessionId>([sid]))
    const consent = new ObservationConsentManager(ctx, { canControl: () => true })
    const states = new ObservationStateRegistry(ctx)
    cleanups.push(() => states.dispose())
    await consent.authorize(fakeAgent as never, 'observe', 'screen', new AbortController().signal)
    await consent.authorize(fakeAgent as never, 'control', 'screen', new AbortController().signal)
    const guardStore = new ObservationGuardStore()
    const capSvc = new SkydiveCapabilityService({
      consent, states, getCaptureStore: () => store, getGuardStore: () => guardStore,
      resolveBackend: () => ({ listWindows: async () => [chromeWin], inspectScreen: async () => ({ target: 'screen' }) }),
      getTakeoverLease: () => ({ leaseId: 'lease-p2', armed: true, required: true, listenersConnected: true }),
      isHeld: () => false, isUnavailable: () => false, skipSecurityUiCoverage: true, signal: new AbortController().signal,
    })
    expect(capSvc.prepare(sid, { targetLabel: 'screen' })).toBeDefined()
    const seenDeadlines: number[] = []
    const fastInput = {
      dispatchFast: vi.fn(async (env: { deadlineAt: number; requestId: string; action: { kind: string } }) => {
        seenDeadlines.push(env.deadlineAt - performance.now())
        return {
          status: 'executed' as const,
          performed: env.action.kind,
          requestId: env.requestId,
          fastMouse: env.action.kind === 'double_click',
          fastKeyboard: env.action.kind === 'press_key',
          timings: {},
        }
      }),
    }
    const res = await tryExecuteSkydiveFastToolAction({
      sessionId: sid,
      fastInput: fastInput as never,
      capabilities: capSvc,
      captureStore: store,
      guardStore,
      states,
      raw: { action: 'double_click', target: 'screen', x: 10, y: 10 },
      preliminary: { kind: 'double_click', target: 'screen', x: 10, y: 10, button: 'left' },
      preliminaryTarget: 'screen',
      stepMeta: [{ raw: { action: 'double_click' }, resolvedElementId: 'e9' }],
      fastControl: { mouseSpeed: 'instant', cornerFailSafe: true, dryRun: false },
      awaitVerification: true,
    })
    expect(res.kind).toBe('handled')
    if (res.kind === 'handled') {
      expect(res.receipt.resolvedElementId).toBe('e9')
    }
    const resKey = await tryExecuteSkydiveFastToolAction({
      sessionId: sid,
      fastInput: fastInput as never,
      capabilities: capSvc,
      captureStore: store,
      guardStore,
      states,
      raw: { action: 'press_key', target: 'screen', key: 'Enter' },
      preliminary: { kind: 'press_key', target: 'screen', key: 'Enter' },
      preliminaryTarget: 'screen',
      stepMeta: [{ raw: { action: 'press_key' }, resolvedElementId: 'e10' }],
      fastControl: { mouseSpeed: 'instant', cornerFailSafe: true, dryRun: false },
      awaitVerification: false,
    })
    expect(resKey.kind).toBe('handled')
    if (resKey.kind === 'handled') {
      expect(resKey.receipt.resolvedElementId).toBe('e10')
    }
    expect(seenDeadlines[0]).toBeGreaterThan(FAST_PATH_HARD_DEADLINE_MS + 40)
    expect(seenDeadlines[1]).toBeGreaterThan(FAST_PATH_HARD_DEADLINE_MS + 40)
  })
})
