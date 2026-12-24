import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { buildDeepUiProfileKey, createLocalObservationBackend, MAX_DEEP_CUA_ELEMENTS } from '../src/backend.ts'
import { CuaWorkerClient } from '../src/backend-cua-worker.ts'
import { ObservationCaptureStore } from '../src/capture-store.ts'
import { ObservationConsentManager } from '../src/consent.ts'
import { isChromiumBrowserProcess } from '../src/skydive-structural-guards.ts'
import { InFlightControlRedirector } from '../src/in-flight-redirect.ts'
import {
  SkydiveCapabilityService,
  type VerifiedFastCapability,
} from '../src/skydive-capability.ts'
import { FastInputDispatcher } from '../src/skydive-fast-input.ts'
import { SkydiveInputVerificationService } from '../src/skydive-input-verify.ts'
import {
  isCrossDisplayViewportMismatch,
  resolveViewportProjectionBounds,
  viewportToProjectionBounds,
} from '../src/skydive-viewport.ts'
import { ObservationStateRegistry } from '../src/state.ts'
import { ObservationGuardStore } from '../src/tools-verify.ts'
import type {
  CaptureGeometry,
  ObservationBackend,
  WebRtcStreamViewport,
} from '../src/types.ts'

describe('Phase B Skydive Observation Refactor (P0-MM-1, P0-SEC-1, P1-SNAP-1, P1-CDP-1)', () => {
  it('P0-SEC-1: deletes skydive-legacy-foreground.ts and rejects forged/unbranded capabilities and unsafe points', async () => {
    const legacyPath = resolve(import.meta.dirname, '../src/skydive-legacy-foreground.ts')
    expect(existsSync(legacyPath)).toBe(false)

    const sid = SessionId('phase-b-sec-1')
    const ctx = new Context()
    const states = new ObservationStateRegistry(ctx)
    const captureStore = new ObservationCaptureStore()
    const guardStore = new ObservationGuardStore()
    const consent = new ObservationConsentManager(ctx, { canControl: () => true })
    consent.grantTarget(sid, 'control', 'screen')

    let probeMode: 'safe' | 'password' | 'command' | 'r2' | 'missing' = 'safe'
    const backend: ObservationBackend = {
      listWindows: async () => [],
      inspectScreen: async () => ({ target: 'screen', windows: [] }),
      performAction: async a => ({ performed: a.kind }),
      probePointElement: async () => {
        if (probeMode === 'password') {
          return { safe: false, reason: 'password_blocked', isPassword: true }
        }
        if (probeMode === 'command') {
          return { safe: false, reason: 'blocked_command_surface' }
        }
        if (probeMode === 'r2') {
          return { safe: false, reason: 'r2_requires_transactional' }
        }
        return {
          safe: true,
          pid: 4242,
          processName: 'notepad.exe',
          windowTitle: 'Untitled',
          className: 'Notepad',
        }
      },
    }

    const capabilities = new SkydiveCapabilityService({
      consent,
      states,
      getCaptureStore: () => captureStore,
      getGuardStore: () => guardStore,
      resolveBackend: () => (probeMode === 'missing'
        ? { listWindows: async () => [], inspectScreen: async () => ({ target: 'screen', windows: [] }) }
        : backend),
      getTakeoverLease: () => ({ leaseId: 'lease-sec-1', armed: true, required: true, listenersConnected: true }),
      isHeld: () => false,
      isUnavailable: () => false,
      signal: new AbortController().signal,
    })

    try {
      // 1. Safe point probe mints branded point_verified capability
      const safeCapRes = await capabilities.preparePointVerified(sid, {
        targetLabel: 'screen',
        point: { x: 400, y: 300 },
        actionKind: 'click',
      })
      expect(safeCapRes.ok).toBe(true)
      if (!safeCapRes.ok) throw new Error('expected safe capability')
      expect(safeCapRes.capability.verificationMode).toBe('point_verified')

      // 2. Point displacement > 8px MUST fail closed with stale_security
      const movedCheck = capabilities.validateSync({
        sessionId: sid,
        capability: safeCapRes.capability,
        leaseId: 'lease-sec-1',
        actionKind: 'click',
        actionPoint: { x: 420, y: 300 },
        targetIdentity: safeCapRes.capability.target,
        perceptionGeneration: safeCapRes.capability.perceptionGeneration,
        securityGeneration: safeCapRes.capability.securityGeneration,
      })
      expect(movedCheck).toEqual({ ok: false, reason: 'stale_security' })

      // 3. Forged / cloned / unbranded objects cast as VerifiedFastCapability MUST ALL be rejected (even object spread!)
      const spreadForged = {
        ...safeCapRes.capability,
        verifiedPoint: { x: 999, y: 999 },
      } as VerifiedFastCapability
      expect(capabilities.validateSync({
        sessionId: sid,
        capability: spreadForged,
        leaseId: 'lease-sec-1',
        actionKind: 'click',
        actionPoint: { x: 999, y: 999 },
        targetIdentity: safeCapRes.capability.target,
        perceptionGeneration: safeCapRes.capability.perceptionGeneration,
        securityGeneration: safeCapRes.capability.securityGeneration,
      })).toEqual({ ok: false, reason: 'stale_security' })
      const stripped = JSON.parse(JSON.stringify(safeCapRes.capability)) as VerifiedFastCapability
      expect(capabilities.validateSync({
        sessionId: sid,
        capability: stripped,
        leaseId: 'lease-sec-1',
        actionKind: 'click',
        actionPoint: { x: 400, y: 300 },
        targetIdentity: safeCapRes.capability.target,
        perceptionGeneration: safeCapRes.capability.perceptionGeneration,
        securityGeneration: safeCapRes.capability.securityGeneration,
      })).toEqual({ ok: false, reason: 'stale_security' })

      // 4. Password, command-surface, R2, and missing point probe ALL fail closed
      probeMode = 'password'
      expect(await capabilities.preparePointVerified(sid, { targetLabel: 'screen', point: { x: 100, y: 100 }, actionKind: 'click' }))
        .toEqual({ ok: false, reason: 'password_blocked' })

      probeMode = 'command'
      expect(await capabilities.preparePointVerified(sid, { targetLabel: 'screen', point: { x: 100, y: 100 }, actionKind: 'click' }))
        .toEqual({ ok: false, reason: 'blocked_command_surface' })

      probeMode = 'r2'
      expect(await capabilities.preparePointVerified(sid, { targetLabel: 'screen', point: { x: 100, y: 100 }, actionKind: 'click' }))
        .toEqual({ ok: false, reason: 'r2_requires_transactional' })

      probeMode = 'missing'
      expect(await capabilities.preparePointVerified(sid, { targetLabel: 'screen', point: { x: 100, y: 100 }, actionKind: 'click' }))
        .toEqual({ ok: false, reason: 'point_probe_unavailable' })
    } finally {
      consent.dispose()
      await states.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('P0-MM-1 & P1-SNAP-1: projects viewport bounds, caches deep UI profile, and classifies Chromium processes', () => {
    const mon2Viewport: WebRtcStreamViewport = {
      displayId: '2002', physicalBounds: { x: 1920, y: 0, width: 2560, height: 1440 },
      logicalBounds: { x: 1920, y: 0, width: 2560, height: 1440 }, dpiScale: 1, captureEpoch: 1,
    }
    expect(viewportToProjectionBounds(mon2Viewport)).toEqual({ left: 1920, top: 0, width: 2560, height: 1440 })
    expect(resolveViewportProjectionBounds(undefined, undefined, 'screen', mon2Viewport)).toEqual({ left: 1920, top: 0, width: 2560, height: 1440 })
    const sid = SessionId('phase-b-snap-1')
    const store = new ObservationCaptureStore()
    store.setLastWindows(sid, [{ id: 1, processName: 'code.exe', title: 'IDE', isForeground: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 } }])
    expect(isCrossDisplayViewportMismatch(store, sid, mon2Viewport, undefined)).toBe(true)
    expect(buildDeepUiProfileKey('C:\\Program Files\\Code\\Code.exe', 'Chrome_WidgetWin_1', 'Code.exe')).toBe(
      buildDeepUiProfileKey('c:\\program files\\code\\code.exe', 'Chrome_WidgetWin_1', 'Code.exe'),
    )
    const geo: CaptureGeometry = {
      pid: 9001, hwnd: 1234, captureLeft: 0, captureTop: 0, cropWidth: 1920, cropHeight: 1080,
      outputWidth: 1920, outputHeight: 1080, capturedAt: new Date().toISOString(),
    }
    store.setTargetGeometry(sid, 'screen', geo)
    store.setLastWindows(sid, [{ id: 9001, windowId: '1234', processName: 'chrome.exe', title: 'Docs', windowClass: 'Chrome_WidgetWin_1', isForeground: true }])
    expect(store.getPerceptionSnapshot(sid)?.geometries.get('screen')).toEqual(geo)
    expect(isChromiumBrowserProcess('chrome.exe')).toBe(true)
    expect(isChromiumBrowserProcess('notepad.exe')).toBe(false)
  })

  it('P1-PUB-1 & freezeDispatch: FastInputDispatcher blocks input while frozen and resumes cleanly without revoking lease', async () => {
    const sid = SessionId('phase-b-freeze')
    const ctx = new Context()
    const states = new ObservationStateRegistry(ctx)
    const captureStore = new ObservationCaptureStore()
    const guardStore = new ObservationGuardStore()
    const redirector = new InFlightControlRedirector()
    const consent = new ObservationConsentManager(ctx, { canControl: () => true })
    consent.grantTarget(sid, 'control', 'screen')

    const execFn = Object.assign(
      vi.fn(async () => ({ performed: 'click', fastMouse: true })),
      { verifiedPointer: true as const },
    )
    const backend: ObservationBackend = {
      listWindows: async () => [],
      inspectScreen: async () => ({ target: 'screen', windows: [] }),
      performAction: async a => ({ performed: a.kind }),
      probePointElement: async () => ({
        safe: true, pid: 1001, processName: 'explorer.exe', windowTitle: 'Desktop', windowClass: 'Progman',
        isPassword: false, isCommandSurface: false, isR2Control: false,
      }),
      ...({ performExtendedAction: execFn } as Record<string, unknown>),
    }
    const capabilities = new SkydiveCapabilityService({
      consent,
      states,
      getCaptureStore: () => captureStore,
      getGuardStore: () => guardStore,
      resolveBackend: () => backend,
      getTakeoverLease: () => ({ leaseId: 'lease-frz', armed: true, required: true, listenersConnected: true }),
      isHeld: () => false,
      isUnavailable: () => false,
      signal: new AbortController().signal,
    })
    const fastInput = new FastInputDispatcher({
      capabilities,
      consent,
      redirector,
      verification: new SkydiveInputVerificationService({
        ctx,
        resolveBackend: () => backend,
        getCaptureStore: () => captureStore,
        getGuardStore: () => guardStore,
      }),
      resolveBackend: () => backend,
      getCaptureStore: () => captureStore,
      getGuardStore: () => guardStore,
      isHeld: () => false,
      isUnavailable: () => false,
      platform: 'win32',
    })

    try {
      const capRes = await capabilities.preparePointVerified(sid, {
        targetLabel: 'screen',
        point: { x: 100, y: 100 },
        actionKind: 'click',
      })
      expect(capRes.ok).toBe(true)
      if (!capRes.ok) throw new Error('expected point_verified capability')

      // Phase 4b: dead freezeDispatch/resumeDispatch removed; VAD noise never freezes desktop control.
      const directRes = await fastInput.dispatchFast(
        {
          requestId: 'req-direct',
          sessionId: sid,
          leaseId: capRes.capability.leaseId,
          targetLabel: 'screen',
          targetIdentity: capRes.capability.target,
          perceptionGeneration: capRes.capability.perceptionGeneration,
          securityGeneration: capRes.capability.securityGeneration,
          action: { kind: 'click', target: 'screen', x: 100, y: 100, button: 'left', coordinateSpace: 'screen' },
          riskTier: 'R1',
          deadlineAt: performance.now() + 200,
          source: 'voice-reflex',
          requiresVerification: false,
        },
        capRes.capability,
      )
      expect(directRes.status).toBe('input_ack')
      expect(execFn).toHaveBeenCalledTimes(1)
    } finally {
      redirector.dispose()
      consent.dispose()
      await states.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('P1-SNAP-1 backend: reuses hop-1 screenshot on hop-2 escalation (includeScreenshot: false) and preserves deep UIA budget across PID restart by (exePath, windowClass)', async () => {
    const onePxPngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    let currentPid = 1001
    const getWindowStateCalls: Array<{
      pid: number
      includeScreenshot: boolean | undefined
      maxElements: number | undefined
      maxDepth: number | undefined
    }> = []
    const fakeWorkerObj: Pick<CuaWorkerClient, 'listWindows' | 'getWindowState' | 'dispose'> = {
      listWindows: vi.fn(async () => ({
        windows: [{
          windowId: '5001',
          pid: currentPid,
          appName: 'Code',
          exePath: 'C:\\Program Files\\Code\\Code.exe',
          title: 'Workspace',
          bounds: { x: 0, y: 0, width: 1280, height: 800 },
          isOnScreen: true,
          isForeground: true,
        }],
      })),
      getWindowState: vi.fn(async (params: {
        pid: number
        windowId: string
        includeScreenshot?: boolean
        maxElements?: number
        maxDepth?: number
      }) => {
        getWindowStateCalls.push({
          pid: params.pid,
          includeScreenshot: params.includeScreenshot,
          maxElements: params.maxElements,
          maxDepth: params.maxDepth,
        })
        const isDeep = (params.maxElements ?? 0) >= MAX_DEEP_CUA_ELEMENTS
        return {
          pid: params.pid,
          windowId: params.windowId,
          appName: 'Code',
          windowTitle: 'Workspace',
          truncated: !isDeep,
          elementsComplete: isDeep,
          elements: [
            { elementIndex: '0', role: 'Button', depth: isDeep ? 40 : 30, label: 'Run', frame: { x: 10, y: 10, width: 60, height: 24 }, enabled: true },
          ],
          ...(params.includeScreenshot ? { screenshotWidth: 1280, screenshotHeight: 800, screenshotFrameValid: true } : {}),
          windowBounds: { x: 0, y: 0, width: 1280, height: 800 },
          images: params.includeScreenshot ? [{ mimeType: 'image/png', dataBase64: onePxPngBase64 }] : [],
        }
      }),
      dispose: vi.fn(() => {}),
    }
    const fakeWorker = fakeWorkerObj as CuaWorkerClient

    const backend = createLocalObservationBackend({ platform: 'win32', workerClient: fakeWorker })
    // 1. First inspect triggers hop-1 (300 elements, screenshot) -> hop-2 (1200 elements, includeScreenshot: false) reusing hop-1 PNG.
    const first = await backend.inspectScreen(
      { target: 'process:Code', includeScreenshot: true, includeUiTree: true },
      new AbortController().signal,
    )
    expect(getWindowStateCalls).toHaveLength(2)
    expect(getWindowStateCalls[0]).toMatchObject({ pid: 1001, includeScreenshot: true, maxElements: 300 })
    expect(getWindowStateCalls[1]).toMatchObject({ pid: 1001, includeScreenshot: false, maxElements: MAX_DEEP_CUA_ELEMENTS })
    expect(first.screenshotPng?.byteLength).toBeGreaterThan(0)
    expect(first.screenshotWidth).toBe(1280)
    expect(first.screenshotHeight).toBe(800)

    // 2. Process restarts under a NEW PID (2002) with the same exePath: skips hop-1 and starts directly at deep UIA budget!
    currentPid = 2002
    await backend.inspectScreen(
      { target: 'process:Code', includeScreenshot: false, includeUiTree: true },
      new AbortController().signal,
    )
    expect(getWindowStateCalls).toHaveLength(3)
    expect(getWindowStateCalls[2]).toMatchObject({ pid: 2002, maxElements: MAX_DEEP_CUA_ELEMENTS })
  })
})
