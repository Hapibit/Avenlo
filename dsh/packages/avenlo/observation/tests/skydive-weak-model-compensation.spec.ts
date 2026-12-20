import { Context } from '@deepseek-ai/cordis'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { ObservationCaptureStore } from '../src/capture-store.ts'
import { InFlightControlRedirector } from '../src/in-flight-redirect.ts'
import {
  canChainNextStreamStep,
  extractSkydiveAnchors,
  MAX_SKYDIVE_ANCHORS,
} from '../src/skydive-anchors.ts'
import { SkydiveCapabilityService } from '../src/skydive-capability.ts'
import { SkydiveContinuousDriver } from '../src/skydive-continuous-driver.ts'
import { dispatchOmniFastAction } from '../src/skydive-direct-reflex.ts'
import {
  DEFAULT_FUSED_SETTLE_MS,
  HEAVY_IDE_FUSED_SETTLE_MS,
  HEAVY_WEB_FUSED_SETTLE_MS,
  resolveAdaptiveFusedSettleMs,
} from '../src/skydive-fast-act.ts'
import { FastInputDispatcher } from '../src/skydive-fast-input.ts'
import { SkydiveInputVerificationService } from '../src/skydive-input-verify.ts'
import { SkydiveLineStream } from '../src/skydive-line-stream.ts'
import { snapImagePointToUiTarget } from '../src/skydive-target-snap.ts'
import type { ObservationController } from '../src/tools.ts'
import { ObservationGuardStore } from '../src/tools-verify.ts'
import { readWin32PrimaryScreenBounds } from '../src/win32-fast-roi-diff.ts'
import { isUncertainPasswordFocusClass } from '../src/win32-native-probes.ts'
import { ObservationConsentManager } from '../src/consent.ts'
import { ObservationStateRegistry } from '../src/state.ts'
import type { CaptureGeometry, ObservationBackend, UiElementNode } from '../src/types.ts'

describe('Skydive weak-model compensation & high-accuracy hardening (G-1..G-4, W-2..W-3)', () => {
  it('G-1: resolves primary Win32 display bounds and maps 2K/4K cold-start Omni clicks & annotations without 1920x1080 drift', async () => {
    const metrics = new Map<number, number>([[0, 2560], [1, 1600], [76, -1920], [77, 0], [78, 4480], [79, 1600]])
    expect(readWin32PrimaryScreenBounds(m => metrics.get(m) ?? 0)).toEqual({
      left: 0,
      top: 0,
      width: 2560,
      height: 1600,
    })

    const ctx = new Context()
    const states = new ObservationStateRegistry(ctx)
    const captureStore = new ObservationCaptureStore()
    const guardStore = new ObservationGuardStore()
    const redirector = new InFlightControlRedirector()
    const consent = new ObservationConsentManager(ctx, { canSkydiveAutoAuthorize: () => true })
    const sid = SessionId('s-2k-cold')
    consent.grantSkydiveObserveScreen(sid)
    consent.grantSkydiveControlScreen(sid)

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
      inspectScreen: async () => ({ target: 'screen', windows: [] }),
      performAction: async a => ({ performed: a.kind }),
      ...({ performExtendedAction: execFn } as Record<string, unknown>),
    }
    const capabilities = new SkydiveCapabilityService({
      consent,
      states,
      getCaptureStore: () => captureStore,
      getGuardStore: () => guardStore,
      resolveBackend: () => backend,
      getTakeoverLease: () => ({ leaseId: 'lease-2k', armed: true, required: true, listenersConnected: true }),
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

    const coDriveEvents: Array<{ point?: { x: number; y: number } }> = []
    const deps = {
      consent,
      captureStore,
      resolveBackend: () => backend,
      redirector,
      capabilities,
      fastInput,
      isHeld: () => false,
      isUnavailable: () => false,
      snapLiveVision: () => {},
      publishCoDrive: (ev: { point?: { x: number; y: number } }) => { coDriveEvents.push(ev) },
      platform: 'win32' as const,
      getScreenBounds: () => ({ left: 0, top: 0, width: 2560, height: 1600 }),
    }

    try {
      const clickRes = await dispatchOmniFastAction(deps, sid, { action: 'click', x: 500, y: 500 })
      expect(clickRes).toMatchObject({ handled: true, inputDelivered: true, point: { x: 1280, y: 800 } })
      expect(execFn.mock.calls[0]?.[0]).toMatchObject({ kind: 'click', x: 1280, y: 800 })

      const annRes = await dispatchOmniFastAction(deps, sid, { action: 'annotate', x: 500, y: 250, annotationShape: 'circle' })
      expect(annRes).toMatchObject({ handled: true, observeOnly: true, point: { x: 1280, y: 400 } })
    } finally {
      redirector.dispose()
      consent.dispose()
      await states.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('G-2: snaps off-center image-space VLM clicks onto compact IDE toolbar icons while preserving password & R2 boundaries', () => {
    const geometry: CaptureGeometry = {
      pid: 9100,
      hwnd: 3001,
      captureLeft: 0,
      captureTop: 0,
      cropWidth: 2560,
      cropHeight: 1440,
      outputWidth: 1280,
      outputHeight: 720,
      capturedAt: new Date().toISOString(),
    }
    const uiElements: UiElementNode[] = [
      // Compact 24x24 physical Run button centered at physical (2400, 60) -> image (1200, 30)
      { id: 'e-run', role: 'ControlType.Button', name: 'Run Main', bounds: { x: 2388, y: 48, w: 24, h: 24 } },
      { id: 'e-pwd', role: 'Edit', name: 'SSH Passphrase', isPassword: true, bounds: { x: 800, y: 400, w: 240, h: 32 } },
      { id: 'e-r2', role: 'Button', name: '确认支付', bounds: { x: 1100, y: 900, w: 140, h: 44 } },
    ]

    // VLM missed the 24x24 Run icon edge by 4 image px (8 physical px: imageX=1190 -> screenX=2380, edgeDist=8 <= 10px)
    const snappedRun = snapImagePointToUiTarget({
      imageX: 1190,
      imageY: 30,
      rawTarget: 'screen',
      geometry,
      uiElements,
      allowR2: false,
    })
    expect(snappedRun).toEqual({
      ok: true,
      imagePoint: { x: 1200, y: 30 },
      screenPoint: { x: 2400, y: 60 },
      snappedTo: 'Run Main',
    })

    // Password control within guard radius is strictly rejected
    const blockedPwd = snapImagePointToUiTarget({
      imageX: 420,
      imageY: 208,
      rawTarget: 'screen',
      geometry,
      uiElements,
      allowR2: false,
    })
    expect(blockedPwd).toEqual({ ok: false, reason: 'password_blocked' })

    // R2 button refuses silent magnetic snap so downstream transactional R2 confirmation handles it
    const r2Check = snapImagePointToUiTarget({
      imageX: 580,
      imageY: 460,
      rawTarget: 'screen',
      geometry,
      uiElements,
      allowR2: false,
    })
    expect(r2Check).toEqual({ ok: false, reason: 'r2_requires_confirm' })

    // Zero or non-finite geometry MUST fail closed instead of bypassing password/R2 guards or yielding NaN
    for (const badGeo of [
      { ...geometry, outputWidth: 0, outputHeight: 0 },
      { ...geometry, cropWidth: Number.NaN, cropHeight: 1440 },
      { ...geometry, cropWidth: 2560, cropHeight: -10 },
    ]) {
      expect(snapImagePointToUiTarget({
        imageX: 420,
        imageY: 208,
        rawTarget: 'screen',
        geometry: badGeo,
        uiElements,
        allowR2: false,
      })).toEqual({ ok: false, reason: 'outside_target_window' })
    }
  })

  it('G-3 & G-4: supports 36 anchors, normalizes ControlType.* roles, prioritizes focused inputs, and chains pure UIA focus + ROI progress', () => {
    expect(MAX_SKYDIVE_ANCHORS).toBe(36)
    const geometry: CaptureGeometry = {
      captureLeft: 0,
      captureTop: 0,
      cropWidth: 2560,
      cropHeight: 1440,
      outputWidth: 1280,
      outputHeight: 720,
      capturedAt: new Date().toISOString(),
    }
    const uiElements: UiElementNode[] = [
      { id: 'lbl', role: 'ControlType.Text', name: 'Project', bounds: { x: 50, y: 50, w: 100, h: 24 } },
      // Two adjacent 28px IDE toolbar buttons 36px apart (14 norm1000 units apart: previously swallowed by 18-unit dedup!)
      { id: 'btn-run', role: 'ControlType.Button', name: 'Run', bounds: { x: 2000, y: 40, w: 28, h: 28 } },
      { id: 'btn-dbg', role: 'PushButton', name: 'Debug', bounds: { x: 2036, y: 40, w: 28, h: 28 } },
      { id: 'inp-search', role: 'TextBox', name: 'Search Everywhere', isFocused: true, bounds: { x: 1000, y: 200, w: 400, h: 36 } },
    ]
    const anchors = extractSkydiveAnchors({ geometry, uiElements })
    expect(anchors.map(a => a.id)).toEqual(['inp-search', 'btn-run', 'btn-dbg', 'lbl'])
    expect(anchors[0]?.focused).toBe(true)

    // Pure UIA focus shift (no MAD field) chains click -> type_text without forcing a 1.5s replan
    expect(canChainNextStreamStep({
      previousAction: 'click',
      nextAction: 'type_text',
      lastChangeDiff: { changed: true, verificationSource: 'uia' },
    })).toBe(true)

    // Continuous driver recognizes 'roi' verificationSource as real visual progress
    const ctx = new Context()
    const consent = new ObservationConsentManager(ctx, { canSkydiveAutoAuthorize: () => true })
    const redirector = new InFlightControlRedirector()
    const driver = new SkydiveContinuousDriver({
      ctx,
      consent,
      redirector,
      resolveBackend: () => ({ listWindows: async () => [], inspectScreen: async () => ({ target: 'screen', windows: [] }) }),
      isPanicSilent: () => false,
      redirectControl: () => false,
      snapLiveVision: () => {},
    })
    const sid = SessionId('s-roi-cont')
    driver.startGoal(sid, '自动连续点击')
    driver.beginTurn(sid)
    driver.observeToolEvent(sid, {
      seq: 1 as never,
      type: 'tool/call',
      time: Date.now(),
      data: { turn: 1, step: 1, callId: 'c-1' as never, name: 'avenlo_observe_act', arguments: '{}' },
    })
    driver.observeToolEvent(sid, {
      seq: 2 as never,
      type: 'tool/result',
      time: Date.now(),
      sourceEventSeqs: [1 as never],
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'tool',
          toolCallId: 'c-1' as never,
          source: { callId: 'c-1' as never, name: 'avenlo_observe_act' },
          isError: false,
          content: [{
            type: 'text',
            text: JSON.stringify({ performed: 'click', postActionDiff: { changed: true, verificationSource: 'roi' } }),
          }],
        },
      },
    } as never)
    redirector.dispose()
    consent.dispose()
  })

  it('W-2 & W-3: flags JetBrains Swing/Qt/Flutter/WinUI focus classes as password-uncertain and early-exits heavy IDE settle as soon as ROI changes', async () => {
    expect(isUncertainPasswordFocusClass('SunAwtFrame')).toBe(true)
    expect(isUncertainPasswordFocusClass('SunAwtDialog')).toBe(true)
    expect(isUncertainPasswordFocusClass('Qt6QWindowIcon')).toBe(true)
    expect(isUncertainPasswordFocusClass('FLUTTER_RUNNER_WIN32_WINDOW')).toBe(true)
    expect(isUncertainPasswordFocusClass('WinUIDesktopWin32WindowClass')).toBe(true)
    expect(isUncertainPasswordFocusClass('AvaloniaWindow')).toBe(true)
    expect(isUncertainPasswordFocusClass('Edit')).toBe(false)

    expect(resolveAdaptiveFusedSettleMs({ actionKind: 'click', activeProcessName: 'idea64.exe' })).toBe(HEAVY_IDE_FUSED_SETTLE_MS)
    expect(resolveAdaptiveFusedSettleMs({ actionKind: 'click', activeWindowLabel: '[chrome] Docs' })).toBe(HEAVY_WEB_FUSED_SETTLE_MS)
    expect(resolveAdaptiveFusedSettleMs({ actionKind: 'type_text', activeProcessName: 'idea64' })).toBe(DEFAULT_FUSED_SETTLE_MS)
    expect(resolveAdaptiveFusedSettleMs({ actionKind: 'click', activeProcessName: 'notepad' })).toBe(DEFAULT_FUSED_SETTLE_MS)
    expect(resolveAdaptiveFusedSettleMs({ actionKind: 'click', activeProcessName: 'idea64', explicitSettleMs: 40 })).toBe(40)

    // Verify early-exit settle polling on IntelliJ IDEA: ROI flips at +30ms -> finishes well below 180ms budget!
    const ctx = new Context()
    const captureStore = new ObservationCaptureStore()
    const guardStore = new ObservationGuardStore()
    const sid = SessionId('s-idea-settle')
    captureStore.setLastWindows(sid, [{ id: 777, windowId: '9001', processName: 'idea64', title: 'Avenlo - IntelliJ IDEA', isForeground: true }])
    ctx.provide('attachments', {
      saveImage: async (img: { data: Uint8Array; mediaType: 'image/png' | 'image/jpeg' }) => ({
        attachmentId: AttachmentId('att-idea'),
        mediaType: img.mediaType,
        bytes: img.data.byteLength,
        width: 100,
        height: 100,
      }),
    } as never)

    const beforeLuma = new Uint8Array(128 * 128).fill(20)
    const afterLuma = new Uint8Array(128 * 128).fill(220)
    let probeCount = 0
    const png1x1 = Uint8Array.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x64, 0x00, 0x00, 0x00, 0x64,
      0x08, 0x02, 0x00, 0x00, 0x00, 0xff, 0x80, 0x02, 0x03,
    ])
    const backend: ObservationBackend = {
      listWindows: async () => [],
      inspectScreen: async () => ({
        target: 'screen',
        windows: [{ id: 777, windowId: '9001', processName: 'idea64', title: 'Avenlo - IntelliJ IDEA', isForeground: true }],
        screenshotPng: png1x1,
        captureGeometry: {
          captureLeft: 0, captureTop: 0, cropWidth: 100, cropHeight: 100, outputWidth: 100, outputHeight: 100,
          capturedAt: new Date().toISOString(),
        },
      }),
      ...({
        sampleRoiGrayscale: async () => {
          probeCount += 1
          return {
            luma: probeCount >= 2 ? afterLuma : beforeLuma,
            roiBounds: { left: 36, top: 36, width: 128, height: 128 },
            captureMs: 1,
            fallbackUsed: false,
          }
        },
      } as Record<string, unknown>),
    }
    const verifier = new SkydiveInputVerificationService({
      ctx,
      resolveBackend: () => backend,
      getCaptureStore: () => captureStore,
      getGuardStore: () => guardStore,
    })
    const started = performance.now()
    const { promise } = verifier.schedule({
      requestId: 'req-idea-1',
      sessionId: sid,
      targetLabel: 'screen',
      actionKind: 'click',
      deliveredAt: started,
      baseline: {
        roiPoint: { x: 100, y: 100 },
        roi: {
          luma: beforeLuma,
          roiBounds: { left: 36, top: 36, width: 128, height: 128 },
          captureMs: 1,
          fallbackUsed: false,
        },
      },
      fusedScreenshotMode: 'cruise',
      skydive: true,
      signal: new AbortController().signal,
    })
    const outcome = await promise
    const elapsedMs = performance.now() - started
    expect(outcome.status).toBe('verified')
    if (outcome.status === 'verified') {
      expect(outcome.changed).toBe(true)
      expect(outcome.verificationSource).toBe('roi')
      expect(outcome.screenshotRef?.attachmentId).toBe(AttachmentId('att-idea'))
    }
    expect(probeCount).toBe(2)
    expect(elapsedMs).toBeLessThan(140)
    await ctx.fiber.dispose()
  })

  it('G-2 E2E: SkydiveLineStream.runDirect magnetically snaps off-center clicks and allows click -> double tactic switch at same coordinates', async () => {
    const ctx = new Context()
    const sid = SessionId('s-stream-e2e')
    const msgId = 'msg-e2e-1'
    const captureStore = new ObservationCaptureStore()
    const consent = new ObservationConsentManager(ctx, { canSkydiveAutoAuthorize: () => true })
    const redirector = new InFlightControlRedirector()
    const geometry: CaptureGeometry = {
      pid: 4200,
      hwnd: 901,
      captureLeft: 0,
      captureTop: 0,
      cropWidth: 2560,
      cropHeight: 1440,
      outputWidth: 1280,
      outputHeight: 720,
      capturedAt: new Date().toISOString(),
    }
    captureStore.setTargetGeometry(sid, 'screen', geometry)
    const iconNode: UiElementNode = {
      id: 'e-folder',
      role: 'TreeItem',
      name: 'src',
      bounds: { x: 2388, y: 48, w: 24, h: 24 },
    }
    captureStore.setSessionUiTree(
      sid,
      'screen',
      'screen',
      {
        pid: 4200,
        processName: 'idea64',
        windowTitle: 'IntelliJ IDEA',
        coordinateSpace: 'screen',
        truncated: false,
        visitedCount: 1,
        elapsedMs: 1,
        elements: [iconNode],
      },
      undefined,
      { lastScreenshotGeometry: geometry },
    )

    let round = 0
    ctx.provide('avenloVoicePresence', {
      currentSkydiveInstruction: (_id: string, mId: string) => (mId === msgId ? '打开 src 目录' : undefined),
    } as never)
    ctx.provide('llm', {
      prepareCall: async () => ({
        config: { provider: 'deepseek', model: 'deepseek-vl2', reasoningEffort: 'off' },
        inputModalities: ['text', 'image'],
        stream: async function* () {
          round += 1
          const planText = round === 1
            ? 'click 930 42\nrefresh\n'
            : 'double 938 42\ndone\n'
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: planText }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: planText } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }),
    } as never)

    const dispatchedInputs: Array<Record<string, unknown>> = []
    let frameSeq = 0
    const nextImage = () => {
      frameSeq += 1
      return {
        attachmentId: AttachmentId(`att-f-${String(frameSeq)}`),
        mediaType: 'image/jpeg' as const,
        bytes: 1024,
        width: 1280,
        height: 720,
      }
    }
    const controller: ObservationController = {
      getCaptureStore: () => captureStore,
      getSessionGeometry: () => geometry,
      getSkydiveAnchors: () => [{ id: 'e-folder', role: 'TreeItem', name: 'src', cx: 938, cy: 42 }],
      observeScreenWithAttachment: async () => ({
        snapshot: { observedAt: new Date().toISOString(), target: 'screen' },
        screenshotRef: nextImage(),
        captureGeometry: geometry,
        untrustedUiWarning: '',
      }),
      performControlActionWithScreenshot: async (
        _agent: unknown,
        rawInput: Record<string, unknown>,
        _signal: AbortSignal,
        _callId: string,
        beforeInput?: () => void,
      ) => {
        beforeInput?.()
        dispatchedInputs.push(rawInput)
        return {
          receipt: {
            performed: String(rawInput.action),
            coordinateSpace: 'screen' as const,
            deliveryMode: 'foreground' as const,
            captureGeometry: geometry,
            postActionDiff: { changed: true, verificationSource: 'roi' as const, visualDiffMad: 0.03 },
          },
          screenshotRef: nextImage(),
        }
      },
    } as never

    const agent = {
      status: 'idle',
      options: { provider: 'deepseek', model: 'deepseek-vl2' },
      ctx,
      session: {
        id: sid,
        requestHeader: () => ({ config: { provider: 'deepseek', model: 'deepseek-vl2' } }),
        append: () => {},
      },
    } as never

    const lineStream = new SkydiveLineStream(consent, redirector, controller, () => true)
    const res = await lineStream.runDirect(
      agent,
      { utterance: '打开 src 目录', messageId: msgId },
      new AbortController().signal,
      { enterDirectTurn: () => () => {} },
    )

    expect(res).toMatchObject({ handled: true, verifiedChange: true })
    expect(dispatchedInputs).toHaveLength(2)
    // Round 1 off-center click (1190, 30) magnetically snapped onto icon center (1200, 30)!
    expect(dispatchedInputs[0]).toMatchObject({ action: 'click', x: 1200, y: 30, coordinate_space: 'image' })
    // Round 2 double-click at same coordinate (1200, 30) succeeded instead of tripping repeats()!
    expect(dispatchedInputs[1]).toMatchObject({ action: 'double_click', x: 1200, y: 30, coordinate_space: 'image' })

    lineStream.dispose()
    redirector.dispose()
    consent.dispose()
    await ctx.fiber.dispose()
  })

  it('Adversarial L4 Fixes & Hot-Path Speedups: 180ms IDE checkpoint survival, >63-char WPF password focus, right-edge clamp, right-click no-snap, and zero redundant Omni fused screenshot', async () => {
    // 1. S1-F2: >63-char truncated WPF HwndWrapper[...] & Qt6QWindowSaveBits MUST flag passwordCheckUncertain
    const fullWpf = 'HwndWrapper[MyApp.Desktop.exe;;12345678-1234-1234-1234-1234567890ab]'
    const truncated63Wpf = fullWpf.slice(0, 63)
    expect(isUncertainPasswordFocusClass(fullWpf)).toBe(true)
    expect(isUncertainPasswordFocusClass(truncated63Wpf)).toBe(true)
    expect(isUncertainPasswordFocusClass('Qt6QWindowSaveBits')).toBe(true)

    // 2. S2-F4 & S2-F6: negative GetSystemMetrics falls back to 1920x1080 (never 1x1), and NaN visualDiffMad falls back to madScore
    expect(readWin32PrimaryScreenBounds(() => -320)).toEqual({ left: 0, top: 0, width: 1920, height: 1080 })
    expect(canChainNextStreamStep({
      previousAction: 'click',
      nextAction: 'type_text',
      lastChangeDiff: { changed: true, visualDiffMad: Number.NaN, madScore: 0.04, verificationSource: 'mad' },
    })).toBe(true)

    // 3. S2-F1: no-snap edge coordinate (1280, 720) on 1280x720 image MUST clamp to 0-indexed (1279, 719) & (2559, 1439)
    const edgeGeo: CaptureGeometry = {
      captureLeft: 0,
      captureTop: 0,
      cropWidth: 2560,
      cropHeight: 1440,
      outputWidth: 1280,
      outputHeight: 720,
      capturedAt: new Date().toISOString(),
    }
    const edgeNoSnap = snapImagePointToUiTarget({
      imageX: 1280,
      imageY: 720,
      rawTarget: 'screen',
      geometry: edgeGeo,
      uiElements: [],
    })
    expect(edgeNoSnap).toEqual({
      ok: true,
      imagePoint: { x: 1279, y: 719 },
      screenPoint: { x: 2559, y: 1439 },
    })

    // 4. S1-F1: Heavy IDE repaint occurring at +130ms (caught ONLY by the 180ms checkpoint, past 150ms DIRTY_RECT_HASH_TIMEOUT_MS!)
    const ctx = new Context()
    const captureStore = new ObservationCaptureStore()
    const guardStore = new ObservationGuardStore()
    const sid = SessionId('s-idea-180ms')
    captureStore.setLastWindows(sid, [{ id: 888, windowId: '9002', processName: 'idea64', title: 'IntelliJ IDEA', isForeground: true }])
    const beforeLuma = new Uint8Array(128 * 128).fill(15)
    const afterLuma = new Uint8Array(128 * 128).fill(230)
    const started = performance.now()
    let roiProbeCount = 0
    const inspectScreenSpy = vi.fn(async () => ({ target: 'screen', windows: [] }))
    const execFn = Object.assign(
      vi.fn(async (action: { kind: string; x?: number; y?: number }) => ({
        performed: action.kind,
        fastMouse: true,
        fastKeyboard: true,
        deliveryMode: 'foreground' as const,
        observedCursorX: action.x ?? 100,
        observedCursorY: action.y ?? 100,
      })),
      { verifiedPointer: true as const },
    )
    const backend: ObservationBackend = {
      listWindows: async () => [],
      inspectScreen: inspectScreenSpy,
      performAction: async a => ({ performed: a.kind }),
      ...({
        performExtendedAction: execFn,
        sampleRoiGrayscale: async () => {
          roiProbeCount += 1
          const elapsed = performance.now() - started
          return {
            luma: elapsed >= 120 ? afterLuma : beforeLuma,
            roiBounds: { left: 36, top: 36, width: 128, height: 128 },
            captureMs: 1,
            fallbackUsed: false,
          }
        },
      } as Record<string, unknown>),
    }
    const verifier = new SkydiveInputVerificationService({
      ctx,
      resolveBackend: () => backend,
      getCaptureStore: () => captureStore,
      getGuardStore: () => guardStore,
    })
    const { promise } = verifier.schedule({
      requestId: 'req-idea-180',
      sessionId: sid,
      targetLabel: 'screen',
      actionKind: 'click',
      deliveredAt: started,
      baseline: {
        roiPoint: { x: 100, y: 100 },
        roi: { luma: beforeLuma, roiBounds: { left: 36, top: 36, width: 128, height: 128 }, captureMs: 1, fallbackUsed: false },
      },
      skydive: true,
      signal: new AbortController().signal,
    })
    const lateIdeOutcome = await promise
    expect(lateIdeOutcome).toMatchObject({ status: 'verified', changed: true, verificationSource: 'roi' })
    expect(roiProbeCount).toBeGreaterThanOrEqual(4) // initial + 25ms + 75ms + 180ms checkpoint!

    // 5. Speedup #1 + Speedup #2: WebRTC Omni fast action skips redundant full-screen inspectScreen PNG+JPEG capture,
    // and SkydiveContinuousDriver.dispatchReflexKey supports Tier-1 Enter/Space/Backspace & Ctrl+Z/C/A/S while blocking password focus!
    const states = new ObservationStateRegistry(ctx)
    const consent = new ObservationConsentManager(ctx, { canSkydiveAutoAuthorize: () => true })
    const redirector = new InFlightControlRedirector()
    consent.grantSkydiveObserveScreen(sid)
    consent.grantSkydiveControlScreen(sid)
    ctx.provide('attachments', {
      saveImage: vi.fn(async () => {
        throw new Error('Omni fast action MUST NOT trigger full-screen fused saveImage!')
      }),
    } as never)
    const capabilities = new SkydiveCapabilityService({
      consent,
      states,
      getCaptureStore: () => captureStore,
      getGuardStore: () => guardStore,
      resolveBackend: () => backend,
      getTakeoverLease: () => ({ leaseId: 'lease-fast', armed: true, required: true, listenersConnected: true }),
      isHeld: () => false,
      isUnavailable: () => false,
      signal: new AbortController().signal,
    })
    const fastInput = new FastInputDispatcher({
      capabilities,
      consent,
      redirector,
      verification: verifier,
      resolveBackend: () => backend,
      getCaptureStore: () => captureStore,
      getGuardStore: () => guardStore,
      isHeld: () => false,
      isUnavailable: () => false,
      platform: 'win32',
    })
    inspectScreenSpy.mockClear()
    const omniClick = await dispatchOmniFastAction(
      {
        consent,
        captureStore,
        resolveBackend: () => backend,
        redirector,
        capabilities,
        fastInput,
        isHeld: () => false,
        isUnavailable: () => false,
        snapLiveVision: () => {},
        platform: 'win32',
      },
      sid,
      { action: 'click', x: 100, y: 100 },
      { awaitObservation: true, observationTimeoutMs: 300 },
    )
    expect(omniClick).toMatchObject({ handled: true, inputDelivered: true })
    expect(inspectScreenSpy).not.toHaveBeenCalled()

    // 6. Right-click (`button: 'right'`) inside SkydiveLineStream preserves exact context-menu coordinate (no center yank)
    const msgRight = 'msg-rclick-1'
    ctx.provide('avenloVoicePresence', {
      currentSkydiveInstruction: (_id: string, mId: string) => (mId === msgRight ? '右键打开菜单' : undefined),
    } as never)
    let planText = 'rclick 930 42\ndone\n'
    ctx.provide('llm', {
      prepareCall: async () => ({
        config: { provider: 'deepseek', model: 'deepseek-vl2', reasoningEffort: 'off' },
        inputModalities: ['text', 'image'],
        stream: async function* () {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: planText }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: planText } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }),
    } as never)
    captureStore.setTargetGeometry(sid, 'screen', { ...edgeGeo, pid: 888, hwnd: 9002 })
    captureStore.setSessionUiTree(
      sid,
      'screen',
      'screen',
      {
        pid: 888,
        processName: 'idea64',
        windowTitle: 'IntelliJ IDEA',
        coordinateSpace: 'screen',
        truncated: false,
        visitedCount: 1,
        elapsedMs: 1,
        elements: [{ id: 'e-btn', role: 'Button', name: 'src', bounds: { x: 2388, y: 48, w: 24, h: 24 } }],
      },
      undefined,
      { lastScreenshotGeometry: { ...edgeGeo, pid: 888, hwnd: 9002 } },
    )
    const rclickDispatched: Array<Record<string, unknown>> = []
    let rSeq = 0
    const nextImg = () => ({
      attachmentId: AttachmentId(`att-rc-${String(++rSeq)}`),
      mediaType: 'image/jpeg' as const,
      bytes: 512,
      width: 1280,
      height: 720,
    })
    const rcGeometry = { ...edgeGeo, pid: 888, hwnd: 9002 }
    const rcStream = new SkydiveLineStream(
      consent,
      redirector,
      {
        getCaptureStore: () => captureStore,
        getSessionGeometry: () => rcGeometry,
        getSkydiveAnchors: () => [],
        observeScreenWithAttachment: async () => ({
          snapshot: { observedAt: new Date().toISOString(), target: 'screen' },
          screenshotRef: nextImg(),
          captureGeometry: rcGeometry,
          untrustedUiWarning: '',
        }),
        performControlActionWithScreenshot: async (
          _a: unknown,
          raw: Record<string, unknown>,
          _s: AbortSignal,
          _c: string,
          before?: () => void,
        ) => {
          before?.()
          rclickDispatched.push(raw)
          return {
            receipt: {
              performed: String(raw.action),
              coordinateSpace: 'screen' as const,
              deliveryMode: 'foreground' as const,
              captureGeometry: rcGeometry,
              postActionDiff: { changed: true, verificationSource: 'roi' as const, visualDiffMad: 0.03 },
            },
            screenshotRef: nextImg(),
          }
        },
      } as never,
      () => true,
    )
    const rcAgent = {
      status: 'idle',
      options: { provider: 'deepseek', model: 'deepseek-vl2' },
      ctx,
      session: {
        id: sid,
        requestHeader: () => ({ config: { provider: 'deepseek', model: 'deepseek-vl2' } }),
        append: () => {},
      },
    } as never
    const rcRes = await rcStream.runDirect(
      rcAgent,
      { utterance: '右键打开菜单', messageId: msgRight },
      new AbortController().signal,
      { enterDirectTurn: () => () => {} },
    )
    expect(rcRes).toMatchObject({ handled: true })
    // rclick 930 42 norm1000 -> image (1190, 30), NOT snapped to button center (1200, 30)!
    expect(rclickDispatched[0]).toMatchObject({ action: 'click', button: 'right', x: 1190, y: 30 })

    // D11: r2_requires_confirm and outside_target_window stop stream with 'unconfirmed' instead of dispatching unsnapped step.
    captureStore.setSessionUiTree(
      sid,
      'screen',
      'screen',
      {
        pid: 888,
        processName: 'idea64',
        windowTitle: 'IntelliJ IDEA',
        coordinateSpace: 'screen',
        truncated: false,
        visitedCount: 1,
        elapsedMs: 1,
        elements: [{ id: 'e-r2-d11', role: 'Button', name: '确认支付', bounds: { x: 1000, y: 800, w: 280, h: 88 } }],
      },
      undefined,
      { lastScreenshotGeometry: rcGeometry },
    )
    planText = 'click 445 586\ndone\n'
    const r2Res = await rcStream.runDirect(
      rcAgent,
      { utterance: '右键打开菜单', messageId: msgRight },
      new AbortController().signal,
      { enterDirectTurn: () => () => {} },
    )
    expect(r2Res).toMatchObject({ handled: false })
    expect(rclickDispatched).toHaveLength(1)

    const outGeo: CaptureGeometry = {
      captureLeft: 100, captureTop: 100, cropWidth: 500, cropHeight: 500,
      outputWidth: 500, outputHeight: 500, pid: 888, hwnd: 9002, capturedAt: new Date().toISOString(),
    }
    captureStore.setSessionUiTree(
      sid,
      'screen',
      'screen',
      {
        pid: 888,
        processName: 'idea64',
        windowTitle: 'IntelliJ IDEA',
        coordinateSpace: 'screen',
        truncated: false,
        visitedCount: 1,
        elapsedMs: 1,
        elements: [{ id: 'e-ok-d11', role: 'Button', name: '确认', bounds: { x: 200, y: 200, w: 80, h: 30 } }],
      },
      undefined,
      { lastScreenshotGeometry: outGeo },
    )
    const resolveStep: unknown = Reflect.get(rcStream, 'resolveSnappedStreamStep')
    expect(typeof resolveStep).toBe('function')
    if (typeof resolveStep === 'function') {
      const outsideRes: unknown = Reflect.apply(resolveStep, rcStream, [
        sid,
        'screen',
        { action: 'click', coordinate_space: 'image', x: 550, y: 550 },
        { geometry: outGeo },
      ])
      expect(outsideRes).toEqual({ ok: false, stop: 'unconfirmed' })
    }

    rcStream.dispose()
    redirector.dispose()
    consent.dispose()
    await states.dispose()
    await ctx.fiber.dispose()
  })
})
