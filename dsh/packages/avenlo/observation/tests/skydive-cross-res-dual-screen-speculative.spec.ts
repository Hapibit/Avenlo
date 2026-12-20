import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { createLocalObservationBackend, MAX_CUA_ELEMENTS } from '../src/backend.ts'
import { createBrowserLaneProvider } from '../src/browser-lane.ts'
import { ObservationCaptureStore } from '../src/capture-store.ts'
import { ObservationConsentManager } from '../src/consent.ts'
import { commitAtomicFrame } from '../src/frame-snapshot.ts'
import { InFlightControlRedirector } from '../src/in-flight-redirect.ts'
import { SkydiveCapabilityService } from '../src/skydive-capability.ts'
import {
  dispatchOmniFastAction,
  SkydiveSpeculativeHoverStore,
  speculateDirectNamedTarget,
} from '../src/skydive-direct-reflex.ts'
import { FastInputDispatcher } from '../src/skydive-fast-input.ts'
import { SkydiveInputVerificationService } from '../src/skydive-input-verify.ts'
import {
  resolveSnapMetrics,
  resolveUniqueNamedTarget,
  snapNormPointToUiTarget,
} from '../src/skydive-target-snap.ts'
import { ObservationStateRegistry } from '../src/state.ts'
import { ObservationGuardStore } from '../src/tools-verify.ts'
import type { CaptureGeometry, CoDriveEvent, ObservationBackend, UiElementNode } from '../src/types.ts'

describe('Skydive 1K/2K/4K cross-resolution, asymmetric dual-monitor, speculative pre-hover & browser UIA optimization', () => {
  it('1K/2K/4K/Ultrawide adaptive Fitts-snap: snaps 520px wide search bars on 1K/split screens, rejects offscreen virtualized UIA nodes, and normalizes spoken container suffixes safely', () => {
    const geometries: readonly { readonly label: string; readonly geo: CaptureGeometry; readonly scale: number }[] = [
      {
        label: '1366x768 laptop',
        geo: {
          captureLeft: 0, captureTop: 0, cropWidth: 1366, cropHeight: 768,
          outputWidth: 1280, outputHeight: 720, capturedAt: new Date().toISOString(),
        },
        scale: 0.75,
      },
      {
        label: '1920x1080 1K',
        geo: {
          captureLeft: 0, captureTop: 0, cropWidth: 1920, cropHeight: 1080,
          outputWidth: 1280, outputHeight: 720, capturedAt: new Date().toISOString(),
        },
        scale: 0.75,
      },
      {
        label: '2560x1600 2K',
        geo: {
          captureLeft: 0, captureTop: 0, cropWidth: 2560, cropHeight: 1600,
          outputWidth: 1280, outputHeight: 800, capturedAt: new Date().toISOString(),
        },
        scale: 1,
      },
      {
        label: '3840x2160 4K 200%',
        geo: {
          captureLeft: 0, captureTop: 0, cropWidth: 3840, cropHeight: 2160,
          outputWidth: 1280, outputHeight: 720, capturedAt: new Date().toISOString(),
        },
        scale: 1.42,
      },
    ]

    for (const item of geometries) {
      const metrics = resolveSnapMetrics(item.geo)
      expect(metrics.securityGuardRadiusPx, item.label).toBeGreaterThanOrEqual(40)
      expect(metrics.postSnapGuardScanRadiusPx, item.label).toBeGreaterThanOrEqual(280)

      const searchWidth = Math.round(520 * Math.max(1, item.scale))
      const searchHeight = Math.round(38 * Math.max(1, item.scale))
      const searchCenter = { x: 200 + Math.round(searchWidth / 2), y: 120 + Math.round(searchHeight / 2) }
      const searchBar: UiElementNode = {
        id: 'e-search',
        role: 'edit',
        name: '搜索',
        bounds: { x: 200, y: 120, w: searchWidth, h: searchHeight },
        center: searchCenter,
        enabled: true,
      }
      const normX = Math.round(((searchCenter.x + 14) / item.geo.cropWidth) * 1000)
      const normY = Math.round(((searchCenter.y - 6) / item.geo.cropHeight) * 1000)
      const snapped = snapNormPointToUiTarget({
        normX,
        normY,
        rawTarget: 'screen',
        targetName: '搜索框',
        geometry: item.geo,
        uiElements: [searchBar],
      })
      expect(snapped, item.label).toEqual({
        ok: true,
        point: {
          x: Math.round(searchBar.bounds.x + searchBar.bounds.w / 2),
          y: Math.round(searchBar.bounds.y + searchBar.bounds.h / 2),
        },
        snappedTo: '搜索',
      })
    }

    // Offscreen virtualized UIA node at y = 2400 on 1080p screen MUST be rejected!
    const geo1k: CaptureGeometry = {
      captureLeft: 0,
      captureTop: 0,
      cropWidth: 1920,
      cropHeight: 1080,
      outputWidth: 1280,
      outputHeight: 720,
      capturedAt: new Date().toISOString(),
    }
    const offscreenNode: UiElementNode = {
      id: 'e-offscreen',
      role: 'listitem',
      name: '订单详情',
      bounds: { x: 400, y: 2400, w: 200, h: 36 },
      center: { x: 500, y: 2418 },
      enabled: true,
    }
    expect(resolveUniqueNamedTarget({
      targetLabel: '订单详情',
      rawTarget: 'screen',
      geometry: geo1k,
      uiElements: [offscreenNode],
    })).toEqual({ ok: false, reason: 'no_unique_match' })

    // Natural spoken suffixes ('搜索框' -> '搜索', '地址栏' -> '地址', 'search box' -> 'search')
    // match while 2-char stems ('邮箱', '边框', '专区') do NOT over-strip!
    const visibleNodes: UiElementNode[] = [
      { id: 'e1', role: 'edit', name: '搜索', bounds: { x: 100, y: 100, w: 520, h: 36 }, center: { x: 360, y: 118 }, enabled: true },
      { id: 'e2', role: 'edit', name: '地址', bounds: { x: 100, y: 180, w: 600, h: 34 }, center: { x: 400, y: 197 }, enabled: true },
      { id: 'e3', role: 'button', name: '邮', bounds: { x: 100, y: 260, w: 40, h: 32 }, center: { x: 120, y: 276 }, enabled: true },
      { id: 'e4', role: 'button', name: '边', bounds: { x: 200, y: 260, w: 40, h: 32 }, center: { x: 220, y: 276 }, enabled: true },
    ]
    expect(resolveUniqueNamedTarget({ targetLabel: '搜索框', rawTarget: 'screen', geometry: geo1k, uiElements: visibleNodes }))
      .toMatchObject({ ok: true, point: { x: 360, y: 118 }, label: '搜索' })
    expect(resolveUniqueNamedTarget({ targetLabel: '地址栏', rawTarget: 'screen', geometry: geo1k, uiElements: visibleNodes }))
      .toMatchObject({ ok: true, point: { x: 400, y: 197 }, label: '地址' })
    expect(resolveUniqueNamedTarget({ targetLabel: '邮箱', rawTarget: 'screen', geometry: geo1k, uiElements: visibleNodes }))
      .toEqual({ ok: false, reason: 'no_unique_match' })
    expect(resolveUniqueNamedTarget({ targetLabel: '边框', rawTarget: 'screen', geometry: geo1k, uiElements: visibleNodes }))
      .toEqual({ ok: false, reason: 'no_unique_match' })
  })

  it('Asymmetric dual-monitor (1K 1920x1080 + 2K 2560x1440 / negative left monitor): projects screen:2 and screen:all onto their own bounds without Monitor 1 hijack', async () => {
    const ctx = new Context()
    const states = new ObservationStateRegistry(ctx)
    const captureStore = new ObservationCaptureStore()
    const guardStore = new ObservationGuardStore()
    const redirector = new InFlightControlRedirector()
    const consent = new ObservationConsentManager(ctx, { canSkydiveAutoAuthorize: () => true })
    const sid = SessionId('s-dual-asymmetric')
    const fakeAgent = { id: sid, session: { id: sid }, ctx } as never
    ctx.provide('agents', {
      get: (id: SessionId) => (id === sid ? fakeAgent : undefined),
      roots: () => [fakeAgent],
    } as never)
    await consent.authorize(fakeAgent, 'observe', 'screen:2', new AbortController().signal)
    await consent.authorize(fakeAgent, 'control', 'screen:2', new AbortController().signal)

    const nowIso = new Date().toISOString()
    commitAtomicFrame(captureStore, sid, {
      targetKey: 'screen',
      geometry: {
        captureLeft: 0, captureTop: 0, cropWidth: 1920, cropHeight: 1080,
        outputWidth: 1280, outputHeight: 720, capturedAt: nowIso,
      },
      deleteGeometryWhenMissing: false,
    })
    const mon2Geo: CaptureGeometry = {
      captureLeft: 1920, captureTop: -180, cropWidth: 2560, cropHeight: 1440, outputWidth: 1280, outputHeight: 720, capturedAt: nowIso,
    }
    commitAtomicFrame(captureStore, sid, {
      targetKey: 'screen:2',
      geometry: mon2Geo,
      deleteGeometryWhenMissing: false,
    })
    captureStore.setSessionUiTree(sid, 'screen:2', 'screen:2', {
      windowTitle: 'IDE',
      processName: 'Code.exe',
      pid: 1002,
      coordinateSpace: 'screen',
      truncated: false,
      visitedCount: 1,
      elapsedMs: 2,
      elements: [
        {
          id: 'e-outline',
          role: 'button',
          name: '大纲',
          bounds: { x: 3180, y: 520, w: 80, h: 40 },
          center: { x: 3220, y: 540 },
          enabled: true,
        },
        {
          id: 'e-del-m2',
          role: 'button',
          name: '删除账户',
          bounds: { x: 3500, y: 520, w: 100, h: 40 },
          center: { x: 3550, y: 540 },
          enabled: true,
        },
      ],
    })

    // Temporarily revoke 'screen' control so active target resolves strictly to 'screen:2'
    const onlyScreen2Consent = {
      activeTargets: () => ['screen:2'],
      hasSessionGrant: (_s: SessionId, _t: 'observe' | 'control', target: string) => target === 'screen:2',
      getControlSignal: (s: SessionId) => consent.getControlSignal(s),
      isSkydiveAutoSuppressed: () => false,
    }

    const execFn = vi.fn(async (action: { kind: string; x?: number; y?: number }) => ({
      performed: action.kind,
      fastMouse: true,
      deliveryMode: 'foreground' as const,
      observedCursorX: action.x ?? 0,
      observedCursorY: action.y ?? 0,
    }))
    Object.assign(execFn, { verifiedPointer: true as const })
    const backend: ObservationBackend = {
      listWindows: async () => [],
      inspectScreen: async () => ({ target: 'screen:2', windows: [] }),
      performAction: async a => ({ performed: a.kind }),
      ...({ performExtendedAction: execFn } as Record<string, unknown>),
    }
    const capabilities = new SkydiveCapabilityService({
      consent,
      states,
      getCaptureStore: () => captureStore,
      getGuardStore: () => guardStore,
      resolveBackend: () => backend,
      getTakeoverLease: () => ({ leaseId: 'lease-dual', armed: true, required: true, listenersConnected: true }),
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
      // x=508, y=500 on Monitor 2 [1920, -180, 2560, 1440] -> (1920 + 1300 = 3220, -180 + 720 = 540) -> snaps onto '大纲'!
      // Previously readCachedPerception set projectionGeometry = 'screen' [0, 0, 1920, 1080],
      // projecting onto Monitor 1 and failing outside_target_window!
      const res = await dispatchOmniFastAction({
        consent: onlyScreen2Consent,
        captureStore,
        resolveBackend: () => backend,
        redirector,
        capabilities,
        fastInput,
        isHeld: () => false,
        isUnavailable: () => false,
        snapLiveVision: () => {},
        platform: 'win32',
      }, sid, { action: 'click', x: 508, y: 500, targetName: '大纲' })

      expect(res).toMatchObject({
        handled: true,
        inputDelivered: true,
        point: { x: 3220, y: 540 },
        snappedTo: '大纲',
      })

      // Destructive R2 control on consented Monitor 2 MUST still require explicit confirmation!
      const r2OnMon2 = await dispatchOmniFastAction({
        consent: onlyScreen2Consent,
        captureStore,
        resolveBackend: () => backend,
        redirector,
        capabilities,
        fastInput,
        isHeld: () => false,
        isUnavailable: () => false,
        snapLiveVision: () => {},
        platform: 'win32',
      }, sid, { action: 'click', x: 637, y: 500, targetName: '删除账户' })
      expect(r2OnMon2).toEqual({ handled: false, delegate: true, reason: 'r2_requires_confirm' })
    } finally {
      redirector.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('Partial ASR Speculative Pre-Hover: glides dry_run Ghost Spotlight during speech, pre-samples 128x128 ROI baseline once, reuses baseline on final WebRTC/Direct click without double GDI probe, and clears immediately on mid-sentence repair', async () => {
    const ctx = new Context()
    const states = new ObservationStateRegistry(ctx)
    const captureStore = new ObservationCaptureStore()
    const guardStore = new ObservationGuardStore()
    const redirector = new InFlightControlRedirector()
    const consent = new ObservationConsentManager(ctx, { canSkydiveAutoAuthorize: () => true })
    const sid = SessionId('s-speculative-hover')
    consent.grantSkydiveObserveScreen(sid)
    consent.grantSkydiveControlScreen(sid)

    const nowIso = new Date().toISOString()
    commitAtomicFrame(captureStore, sid, {
      targetKey: 'screen',
      geometry: {
        captureLeft: 0, captureTop: 0, cropWidth: 1920, cropHeight: 1080,
        outputWidth: 1280, outputHeight: 720, capturedAt: nowIso,
      },
      deleteGeometryWhenMissing: false,
    })
    captureStore.setSessionUiTree(sid, 'screen', 'screen', {
      windowTitle: 'Settings',
      processName: 'SystemSettings.exe',
      pid: 1003,
      coordinateSpace: 'screen',
      truncated: false,
      visitedCount: 2,
      elapsedMs: 2,
      elements: [
        { id: 'e-set', role: 'button', name: '设置', bounds: { x: 920, y: 500, w: 80, h: 40 }, center: { x: 960, y: 520 }, enabled: true },
        { id: 'e-del', role: 'button', name: '删除账户', bounds: { x: 1100, y: 500, w: 100, h: 40 }, center: { x: 1150, y: 520 }, enabled: true },
      ],
    })

    let roiSampleCalls = 0
    const beforeLuma = new Uint8Array(128 * 128).fill(40)
    const afterLuma = new Uint8Array(128 * 128).fill(210)
    let clicked = false

    const execFn = vi.fn(async (action: { kind: string; x?: number; y?: number }) => {
      clicked = true
      return {
        performed: action.kind,
        fastMouse: true,
        deliveryMode: 'foreground' as const,
        observedCursorX: action.x ?? 0,
        observedCursorY: action.y ?? 0,
      }
    })
    Object.assign(execFn, { verifiedPointer: true as const })

    const backend: ObservationBackend = {
      listWindows: async () => [],
      inspectScreen: async () => ({ target: 'screen', windows: [] }),
      performAction: async a => ({ performed: a.kind }),
      sampleRoiGrayscale: async (x, y) => {
        roiSampleCalls += 1
        return {
          roiBounds: { left: x - 64, top: y - 64, width: 128, height: 128 },
          luma: clicked ? afterLuma : beforeLuma,
          captureMs: 0.4,
          fallbackUsed: false,
        }
      },
      probeFocusedElement: async () => ({ activeWindow: '[SystemSettings.exe] Settings', focusedElement: 'button:设置' }),
      ...({ performExtendedAction: execFn } as Record<string, unknown>),
    }

    const capabilities = new SkydiveCapabilityService({
      consent,
      states,
      getCaptureStore: () => captureStore,
      getGuardStore: () => guardStore,
      resolveBackend: () => backend,
      getTakeoverLease: () => ({ leaseId: 'lease-spec', armed: true, required: true, listenersConnected: true }),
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

    const coDriveEvents: CoDriveEvent[] = []
    const speculativeStore = new SkydiveSpeculativeHoverStore()
    const deps = {
      consent,
      captureStore,
      resolveBackend: () => backend,
      redirector,
      capabilities,
      fastInput,
      speculativeStore,
      isHeld: () => false,
      isUnavailable: () => false,
      snapLiveVision: () => {},
      publishCoDrive: (ev: CoDriveEvent) => { coDriveEvents.push(ev) },
      platform: 'win32' as const,
    }

    try {
      // 1. Risky R2 button MUST be rejected during speculation with zero spotlight emit!
      const riskySpec = await speculateDirectNamedTarget(deps, sid, { utteranceId: 'u-1', targetLabel: '删除账户' })
      expect(riskySpec.armed).toBe(false)
      expect(coDriveEvents).toHaveLength(0)

      // 2. Clean partial ("点击设置") glides dry_run spotlight immediately + pre-samples ROI baseline once; duplicate partial dedupes!
      const armed1 = await speculateDirectNamedTarget(deps, sid, { utteranceId: 'u-1', targetLabel: '设置' })
      expect(armed1).toMatchObject({ armed: true, label: '设置', point: { x: 960, y: 520 } })
      expect(execFn).not.toHaveBeenCalled()
      expect(coDriveEvents).toHaveLength(1)
      expect(coDriveEvents[0]).toMatchObject({
        active: true,
        sessionId: sid,
        phase: 'spotlight',
        mode: 'dry_run',
        ripple: false,
        point: { x: 960, y: 520 },
        label: '设置',
      })
      expect(roiSampleCalls).toBe(1)

      // Duplicate streaming partial for same target MUST NOT re-emit CoDrive or re-sample GDI ROI!
      const armedDup = await speculateDirectNamedTarget(deps, sid, { utteranceId: 'u-1', targetLabel: '设置按钮' })
      expect(armedDup).toMatchObject({ armed: true, deduplicated: true })
      expect(coDriveEvents).toHaveLength(1)
      expect(roiSampleCalls).toBe(1)

      // 3. Final WebRTC Omni click arrives with +4px quantization drift (964, 518 -> snaps to 960, 520) and awaitObservation: true:
      //    MUST consume the pre-sampled baseline (0 pre-action sampleRoiGrayscale calls;
      //    only 1 post-action sampleRoiGrayscale call -> total 2 instead of 3!)
      const clickRes = await dispatchOmniFastAction(
        deps,
        sid,
        { action: 'click', x: 502, y: 480, targetName: '设置' },
        { awaitObservation: true, observationTimeoutMs: 300 },
      )
      expect(clickRes).toMatchObject({
        handled: true,
        inputDelivered: true,
        point: { x: 960, y: 520 },
        uiChanged: true,
      })
      expect(roiSampleCalls).toBe(2)

      // 4. Mid-sentence self-correction clears ticket and hides dry_run spotlight immediately!
      await speculateDirectNamedTarget(deps, sid, { utteranceId: 'u-2', targetLabel: '设置' })
      expect(speculativeStore.clear(sid, deps.publishCoDrive)).toBe(true)
      expect(coDriveEvents.at(-1)).toMatchObject({ active: false, sessionId: sid, phase: 'paused' })
    } finally {
      redirector.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('Browser / Electron deep UIA budget & synchronous zero-modal CDP profile confirmation check', async () => {
    // 1. BrowserLaneProvider.isProfileConfirmed is 0ms, pure, and pops ZERO R2 modals when unattached
    const onR2Confirm = vi.fn(async () => true)
    const browserCtx = new Context()
    const consent = new ObservationConsentManager(browserCtx)
    const sid = SessionId('s-browser-check')
    try {
      const lane = createBrowserLaneProvider({
        consent,
        onR2Confirm,
        resolveBackend: () => ({
          browserTool: async () => ({ text: '{"ok":true}', rawJson: '{"ok":true}', isError: false, parsed: { ok: true } }),
        }),
      })
      expect(lane.isProfileConfirmed(sid)).toBe(false)
      expect(onR2Confirm).not.toHaveBeenCalled()

      await lane.execute({ toolName: 'browser_prepare', args: { attachExisting: true }, sessionId: sid }, new AbortController().signal)
      expect(onR2Confirm).toHaveBeenCalledTimes(1)
      expect(lane.isProfileConfirmed(sid)).toBe(true)

      // Bumping controlGeneration invalidates prior profile confirmation immediately!
      consent.revokeSession(sid)
      expect(lane.isProfileConfirmed(sid)).toBe(false)

      // 2. Chromium / Electron windows receive deep UIA budget (> 300 elements, maxDepth 48) while native Win32 apps stay at 300 / 32
      const seenCalls: Array<{ app: string; maxElements?: number; maxDepth?: number }> = []
      const makeFakeWorkerClient = (appName: string, totalElements: number, pid: number) => ({
        warm: () => {},
        listWindows: async () => ({
          windows: [{
            windowId: String(pid), pid, appName, title: `${appName} Main`,
            exePath: `C:\\Windows\\${appName}`, isForeground: true,
            bounds: { x: 0, y: 0, width: 1920, height: 1080 }, zOrder: 1, isOnScreen: true,
          }],
        }),
        getDesktopState: async () => ({ available: false, images: [] }),
        getWindowState: async (params: { maxElements?: number; maxDepth?: number }) => {
          seenCalls.push({
            app: appName,
            ...(params.maxElements !== undefined ? { maxElements: params.maxElements } : {}),
            ...(params.maxDepth !== undefined ? { maxDepth: params.maxDepth } : {}),
          })
          const cap = params.maxElements ?? 300
          const maxD = params.maxDepth ?? 32
          const all = Array.from({ length: totalElements }, (_, idx) => ({
            role: 'button',
            label: `Btn_${String(idx + 1)}`,
            frame: { x: 20 + (idx % 20) * 40, y: 20 + Math.floor(idx / 20) * 30, width: 36, height: 24 },
            depth: idx === 449 ? 42 : 8,
            enabled: true,
          })).filter(el => el.depth <= maxD)
          const elements = all.slice(0, cap)
          const truncated = elements.length < totalElements
          return {
            pid, windowId: String(pid), appName, windowTitle: `${appName} Main`,
            elements, truncated, elementsComplete: !truncated, images: [],
          }
        },
        zoom: async () => ({
          zoomId: 'z1', pid, windowId: String(pid), x1: 0, y1: 0, x2: 10, y2: 10, text: '', rawJson: '{}', isError: false,
        }),
        verifyState: async () => ({ ok: true, status: 0, stable: true }),
        act: async () => ({ performed: 'click' }),
        actBatch: async () => ({ batchSucceeded: true, totalSteps: 0, completedCount: 0, completedSteps: [] }),
        dispose: async () => {},
      })

      const nativeBackend = createLocalObservationBackend({
        platform: 'win32',
        workerClient: makeFakeWorkerClient('notepad.exe', 24, 1001) as never,
      })
      await nativeBackend.inspectScreen(
        { target: 'process:notepad', includeScreenshot: false, includeUiTree: true },
        new AbortController().signal,
      )

      const portalBackend = createLocalObservationBackend({
        platform: 'win32',
        workerClient: makeFakeWorkerClient('acme-internal-portal.exe', 450, 4242) as never,
      })
      const portalReq = { target: 'process:acme-internal-portal', includeScreenshot: false, includeUiTree: true, uiQuery: 'Btn_450' }
      const portalRes1 = await portalBackend.inspectScreen(portalReq, new AbortController().signal)
      const portalRes2 = await portalBackend.inspectScreen(portalReq, new AbortController().signal)

      expect(seenCalls).toEqual([
        { app: 'notepad.exe', maxElements: MAX_CUA_ELEMENTS, maxDepth: 32 },
        { app: 'acme-internal-portal.exe', maxElements: MAX_CUA_ELEMENTS, maxDepth: 32 },
        { app: 'acme-internal-portal.exe', maxElements: 1200, maxDepth: 64 },
        { app: 'acme-internal-portal.exe', maxElements: 1200, maxDepth: 64 },
      ])
      expect(portalRes1.uiTree?.elements.some(el => el.name === 'Btn_450')).toBe(true)
      expect(portalRes2.uiTree?.elements.some(el => el.name === 'Btn_450')).toBe(true)
    } finally {
      await browserCtx.fiber.dispose()
    }
  })
})
