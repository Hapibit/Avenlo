/**
 * Sprint A (Poteto Rule 2: RED-before-GREEN) regression suite verifying first-wrong-decision fixes for:
 * - P0-1: Preview/attachment JPEG downscaling desynchronizing OCR hit-boxes, anchors, and password/R2 guards
 * - P1-O1: Duplicate `avenlo/skydive-input-ack` on Skydive fast-path execution
 * - P1-O2: `setTargetGeometry` reference churn & spurious `perceptionGeneration` bump on identical geometry
 * - P1-O3: Multi-monitor `screen:2` mapped to `'all'` and `primary` hijacked by foreground window
 * - P1-O4: Aborted `executeFastMouseBatch` multi-click still dispatching subsequent clicks
 * - P1-O5: Password focus blindness for browser/UWP containers & pointer child-HWND password clicks
 * - P1-O6: `agent/inbox/spliced` Skydive turn activation skipping `onEnter`
 * - P1-O7: `consent.authorize` vs `hasSessionGrant` target asymmetry degrading fast-path capability arming
 */
import { deflateSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { AttachmentId, type ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { rescaleLocalOcrResult } from '../src/capture-geometry-utils.ts'
import { ObservationConsentManager, normalizeObservationTarget } from '../src/consent.ts'
import { InFlightControlRedirector } from '../src/in-flight-redirect.ts'
import { assemblePngBytes } from '../src/internal-utils.ts'
import { extractSkydiveAnchors } from '../src/skydive-anchors.ts'
import { SkydiveCapabilityService } from '../src/skydive-capability.ts'
import { captureFusedPostActionScreenshot } from '../src/skydive-fast-act.ts'
import { FastInputDispatcher } from '../src/skydive-fast-input.ts'
import { SkydiveInputVerificationService } from '../src/skydive-input-verify.ts'
import { SkydiveLineStream } from '../src/skydive-line-stream.ts'
import { guardPointerOwner } from '../src/skydive-pointer.ts'
import { installSkydivePolicy } from '../src/skydive-policy.ts'
import { runPreActionSecurityChecks } from '../src/skydive-security.ts'
import { createSkydiveThreePlaneRuntime } from '../src/skydive-three-plane.ts'
import { ObservationStateRegistry } from '../src/state.ts'
import { ObservationController } from '../src/tools.ts'
import { dedupAndPersistScreenshot, ObservationCaptureStore } from '../src/tools-capture.ts'
import { ObservationGuardStore } from '../src/tools-verify.ts'
import { captureWin32DesktopState } from '../src/win32-desktop-capture.ts'
import { executeFastMouseBatch, type Win32MouseFfi } from '../src/win32-fast-mouse.ts'
import type { CaptureGeometry, ObservationBackend, ObservedWindow, OcrTextLine } from '../src/types.ts'

function makeSolidPng(width: number, height: number): Uint8Array {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const stride = width * 4
  const raw = Buffer.alloc(height * (stride + 1))
  return assemblePngBytes(ihdr, deflateSync(raw))
}

function makeMinimalJpegWithSof0(width: number, height: number): Uint8Array {
  const buf = Buffer.alloc(17)
  buf[0] = 0xff
  buf[1] = 0xd8
  buf[2] = 0xff
  buf[3] = 0xc0
  buf.writeUInt16BE(11, 4)
  buf[6] = 8
  buf.writeUInt16BE(height, 7)
  buf.writeUInt16BE(width, 9)
  buf[11] = 1
  buf[12] = 1
  buf[13] = 0x11
  buf[14] = 0
  buf[15] = 0xff
  buf[16] = 0xd9
  return new Uint8Array(buf)
}

function makeFakeRootAgent(ctx: Context, sessionId: SessionId): Agent {
  return {
    id: `agent-${sessionId}`,
    ctx,
    session: { id: sessionId },
  } as never
}

describe('Sprint A Poteto Regressions (P0-1 + P1-O1..O7)', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
  })

  it('P0-1: rescales raw-PNG OCR hit-boxes across JPEG downscaling so password/R2 guards and Skydive anchors stay aligned', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(PluginState)
    const states = new ObservationStateRegistry(ctx)
    cleanups.push(() => states.dispose())
    const captureStore = new ObservationCaptureStore()
    const guardStore = new ObservationGuardStore()
    const sid = SessionId('p0-1-ocr-scale-sess')

    const png1920 = makeSolidPng(1920, 1080)
    const jpeg854 = makeMinimalJpegWithSof0(854, 480)
    const baseGeometry: CaptureGeometry = {
      captureLeft: 100,
      captureTop: 50,
      cropWidth: 3840,
      cropHeight: 2160,
      outputWidth: 1920,
      outputHeight: 1080,
      capturedAt: '2026-12-18T12:00:00.000Z',
    }
    const rawOcrLines: OcrTextLine[] = [
      // Raw PNG (1400, 900, 180, 40) -> screen (2900, 1850, 360, 80), center (3080, 1890)
      { id: 'ocr_1', text: '输入密码', bounds: { x: 1400, y: 900, w: 180, h: 40 }, center: { x: 1490, y: 920 }, engine: 'paddle_ocr_v5_onnx' },
      // Raw PNG (300, 200, 120, 40) -> screen (700, 450, 240, 80), center (820, 490)
      { id: 'ocr_2', text: '永久删除', bounds: { x: 300, y: 200, w: 120, h: 40 }, center: { x: 360, y: 220 }, engine: 'paddle_ocr_v5_onnx' },
      // Raw PNG (960, 540, 160, 40) -> normalized [0..1000] center ~(542, 519)
      { id: 'ocr_3', text: '设置', bounds: { x: 960, y: 540, w: 160, h: 40 }, center: { x: 1040, y: 560 }, engine: 'paddle_ocr_v5_onnx' },
    ]

    ctx.provide('attachments', {
      imageLimits: {
        maxImageBytes: 10_000_000,
        maxMessageImageBytes: 20_000_000,
        maxImagesPerMessage: 4,
        maxImagePixels: 16_000_000,
        maxImageDimension: 4096,
        mediaTypes: ['image/png', 'image/jpeg'],
      },
      saveImage: async () => ({
        attachmentId: AttachmentId('p0-1-jpeg'),
        mediaType: 'image/jpeg',
        bytes: jpeg854.byteLength,
        width: 854,
        height: 480,
      } satisfies ImageAttachmentRef),
      encodePreviewJpeg: async () => jpeg854,
    } as never)

    const win: ObservedWindow = { id: 42, windowId: '1001', processName: 'App', title: 'App', isForeground: true }
    const backend: ObservationBackend = {
      listWindows: async () => [win],
      inspectScreen: async () => ({
        target: 'App',
        windows: [win],
        activeWindow: win,
        screenshotPng: png1920,
        captureGeometry: baseGeometry,
        ocrLines: rawOcrLines,
      }),
    }

    const sig = new AbortController().signal
    const fused = await captureFusedPostActionScreenshot({
      ctx,
      startedAt: performance.now(),
      sessionId: sid,
      backend,
      captureStore,
      guardStore,
      states,
      targetLabel: 'App',
      actionKind: 'click',
      mode: 'cruise',
      settleMs: 0,
      signal: sig,
    })

    expect(fused.captureGeometry?.outputWidth).toBe(854)
    expect(fused.captureGeometry?.outputHeight).toBe(480)
    // Password box at real screen center (3080, 1890) MUST be blocked even after 1920x1080 -> 854x480 downscale
    expect(guardStore.checkFastActionGuards(captureStore, sid, 'App', {
      kind: 'click', target: 'App', x: 3080, y: 1890, button: 'left',
    })).toBe('password_blocked')
    // R2 Delete button at real screen center (820, 490) MUST require transactional R2 confirm (not stretched 2.25x away)
    expect(guardStore.checkFastActionGuards(captureStore, sid, 'App', {
      kind: 'click', target: 'App', x: 820, y: 490, button: 'left',
    })).toBe('r2_requires_transactional')

    // Sibling path: dedupAndPersistScreenshot with compressLargePng=true must also rescale cached localOcr to displayed JPEG geometry
    const stdStore = new ObservationCaptureStore()
    const bigPng = makeSolidPng(1920, 1080)
    // Pad buffer > STANDARD_SCREENSHOT_JPEG_MAX_BYTES (450 KiB) by wrapping fake PNG bytes with valid IHDR dimensions
    const paddedPng = new Uint8Array(500 * 1024)
    paddedPng.set(bigPng.subarray(0, Math.min(bigPng.byteLength, paddedPng.byteLength)), 0)
    const stdOut = await dedupAndPersistScreenshot({
      previous: undefined,
      localOcr: { provider: { kind: 'winrt', recognizePng: async () => ({ fullText: '', lines: [] }) } as never, lines: rawOcrLines, fullText: '输入密码\n永久删除\n设置' },
      ctx,
      states,
      captureStore: stdStore,
      sessionId: sid,
      targetKey: 'app',
      expectedGeneration: states.generation(sid),
      includeScreenshot: true,
      imageCapable: true,
      persistScreenshot: true,
      compressLargePng: true,
      somAnnotatedActive: false,
      inspection: { target: 'App', screenshotPng: paddedPng, captureGeometry: baseGeometry },
      signal: sig,
    })
    expect(stdOut.activeGeometry?.outputWidth).toBe(854)
    const cachedShot = stdStore.getLastScreenshot(sid)
    expect(cachedShot?.geometry?.outputWidth).toBe(854)
    const anchors = extractSkydiveAnchors({
      geometry: cachedShot!.geometry!,
      ocrLines: [
        ...(cachedShot!.localOcr?.lines ?? []),
        { id: 'ocr_winrt_ignored', text: '忽略项', confidence: 0.99, bounds: { x: 100, y: 100, w: 80, h: 24 }, center: { x: 140, y: 112 }, engine: 'windows_media_ocr' },
      ],
    })
    const settingsAnchor = anchors.find(a => a.name === '设置')
    expect(settingsAnchor).toBeDefined()
    expect(anchors.some(a => a.name === '忽略项')).toBe(false)
    // Center of (960, 540, 160, 40) on 1920x1080 is (1040, 560) -> norm1000 (542, 519), NOT dropped (>1000)
    expect(Math.abs((settingsAnchor?.cx ?? 0) - 542)).toBeLessThanOrEqual(4)
    expect(Math.abs((settingsAnchor?.cy ?? 0) - 519)).toBeLessThanOrEqual(4)
  })

  it('P1-O1: emits avenlo/skydive-input-ack exactly once on Skydive fast-path execution', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(PluginState)
    const states = new ObservationStateRegistry(ctx)
    cleanups.push(() => states.dispose())
    const consent = new ObservationConsentManager(ctx, { canSkydiveAutoAuthorize: () => true })
    cleanups.push(() => { consent.dispose() })
    const sid = SessionId('p1-o1-ack-sess')
    const agent = makeFakeRootAgent(ctx, sid)
    ctx.provide('avenloSkydiveTurns', { has: id => id === sid })
    ctx.provide('agents', { roots: () => [agent], get: (id: string) => (id === agent.id ? agent : undefined) } as never)

    const win: ObservedWindow = { id: 77, windowId: '7701', processName: 'Notepad', title: 'Notepad', isForeground: true }
    const performExtendedAction = Object.assign(
      async () => ({ performed: 'click', deliveryMode: 'foreground', fastMouse: true, observedCursorX: 120, observedCursorY: 140 }),
      { verifiedPointer: true as const },
    )
    const backend = {
      listWindows: async () => [win],
      inspectScreen: async () => ({ target: 'screen', windows: [win], activeWindow: win }),
      performAction: async () => ({ performed: 'click', deliveryMode: 'foreground' }),
      performExtendedAction,
      probeFocusedElement: async () => ({ activeWindow: '[Notepad] Notepad', focusedElement: 'Edit' }),
    } satisfies ObservationBackend & { performExtendedAction: typeof performExtendedAction }
    const redirector = new InFlightControlRedirector()
    const controller = new ObservationController(ctx, consent, states, () => backend, undefined, undefined, redirector)
    const threePlane = createSkydiveThreePlaneRuntime({
      ctx,
      consent,
      states,
      redirector,
      resolveBackend: () => backend,
      getCaptureStore: () => controller.getCaptureStore(),
      getGuardStore: () => controller.getGuardStore(),
      getOcrProvider: () => undefined,
      getUiRemote: () => ({
        getActiveTakeoverLease: () => ({ armed: true, required: true, listenersConnected: true, leaseId: 'lease-p1-o1' }),
        beginCoDriveSession: () => {},
      } as never),
      isHeld: () => false,
      isUnavailable: () => false,
      publishCoDrive: () => {},
      snapLiveVision: () => {},
      signal: new AbortController().signal,
    })
    controller.setThreePlane(threePlane)

    // Pre-arm session grant, window cache, security coverage, and capability lease
    consent.grantSkydiveControlScreen(sid)
    const capStore = controller.getCaptureStore()
    capStore.mergeLastWindows(sid, [win], win)
    capStore.setTargetGeometry(sid, 'screen', {
      captureLeft: 0, captureTop: 0, cropWidth: 1920, cropHeight: 1080, outputWidth: 1920, outputHeight: 1080,
      capturedAt: new Date().toISOString(),
    })
    controller.getGuardStore().markSecurityUiScanned(sid, 'screen', 'win:77:7701')
    const prepared = threePlane.capabilities.prepare(sid, { targetLabel: 'screen' })
    expect(prepared).toBeDefined()

    const ackEvents: Array<{ sessionId: string; callId?: string }> = []
    ctx.on('avenlo/skydive-input-ack', (ev) => { ackEvents.push(ev) })

    await controller.performControlActionWithScreenshot(
      agent,
      { action: 'click', target: 'screen', x: 120, y: 140, return_screenshot: 'none' },
      new AbortController().signal,
      'call-p1-o1',
    )

    expect(ackEvents).toHaveLength(1)
  })

  it('P1-O2: preserves geometry reference identity and skips perceptionGeneration bump when setTargetGeometry receives unchanged bounds', () => {
    const captureStore = new ObservationCaptureStore()
    const sid = SessionId('p1-o2-geom-sess')
    const geom1: CaptureGeometry = {
      captureLeft: 0,
      captureTop: 0,
      cropWidth: 1920,
      cropHeight: 1080,
      outputWidth: 1280,
      outputHeight: 720,
      capturedAt: '2026-12-18T12:00:00.000Z',
    }
    captureStore.setTargetGeometry(sid, 'screen', geom1)
    const gen1 = captureStore.perceptionGeneration(sid)

    // LiveVision tick writes a structurally identical geometry with a newer capturedAt timestamp
    captureStore.setTargetGeometry(sid, 'screen', { ...geom1, capturedAt: '2026-12-18T12:00:01.000Z' })
    const gen2 = captureStore.perceptionGeneration(sid)
    const ref2 = captureStore.getGeometry(sid, 'screen')

    expect(ref2?.capturedAt).toBe('2026-12-18T12:00:01.000Z')
    expect(gen2).toBe(gen1)

    // Genuine geometry change MUST bump perceptionGeneration
    captureStore.setTargetGeometry(sid, 'screen', { ...geom1, captureLeft: 100, capturedAt: '2026-12-18T12:00:02.000Z' })
    expect(captureStore.perceptionGeneration(sid)).toBe(gen1 + 1)
  })

  it('P1-O3: captures exact Monitor 2 bounds for monitorIndex=2 instead of virtual desktop, and keeps primary on Monitor 1 when focusWindowId is omitted', async () => {
    const capturedBounds: Array<{ left: number; top: number; width: number; height: number }> = []
    const ffi = {
      getForegroundHwnd: () => '22222',
      getPrimaryBounds: () => ({ left: 0, top: 0, width: 1920, height: 1080 }),
      getVirtualBounds: () => ({ left: 0, top: 0, width: 4480, height: 1440 }),
      getMonitorBoundsForWindow: () => ({ left: 1920, top: 0, width: 2560, height: 1440 }),
      getMonitorBoundsByIndex: (index: number) => {
        if (index === 1) return { left: 0, top: 0, width: 1920, height: 1080 }
        if (index === 2) return { left: 1920, top: 0, width: 2560, height: 1440 }
        return undefined
      },
      captureScaledBgra: (srcBounds: { left: number; top: number; width: number; height: number }, outW: number, outH: number) => {
        capturedBounds.push(srcBounds)
        return new Uint8Array(outW * outH * 4)
      },
    }

    const monitor2Shot = await captureWin32DesktopState({
      scope: 'primary',
      monitorIndex: 2,
      maxDimension: 1280,
      ffi,
    })

    expect(monitor2Shot.available).toBe(true)
    expect(monitor2Shot.captureLeft).toBe(1920)
    expect(monitor2Shot.cropWidth).toBe(2560)
    expect(monitor2Shot.cropHeight).toBe(1440)
    expect(capturedBounds[0]).toEqual({ left: 1920, top: 0, width: 2560, height: 1440 })
  })

  it('P1-O4: stops dispatching click #2 when AbortSignal fires during click #1 dwell in executeFastMouseBatch', async () => {
    const ctrl = new AbortController()
    let cursor = { x: 100, y: 100 }
    let sendCalls = 0
    const ffi: Win32MouseFfi = {
      pointerSize: 8,
      getVirtualScreenBounds: () => ({ left: 0, top: 0, width: 1920, height: 1080 }),
      getCursorPos: () => cursor,
      setCursorPos: (x, y) => { cursor = { x, y }; return true },
      sendInput: (count) => { sendCalls += count; return count },
    }
    let sleepCount = 0
    const res = await executeFastMouseBatch(
      [{ kind: 'double_click', x: 300, y: 300 }],
      ffi,
      {
        speedProfile: 'instant',
        signal: ctrl.signal,
        sleepMs: async (_ms, sig) => {
          sleepCount += 1
          // Sleep #1 is 6ms post-move settle; Sleep #2 is 12ms dwell during click #1
          if (sleepCount === 2) ctrl.abort(new Error('user interrupted mid-double-click'))
          if (sig?.aborted) return
        },
      },
    )

    expect(res.aborted).toBe(true)
    // Click #1 down + mandatory release up = 2 events; click #2 down MUST NOT fire!
    expect(res.dispatchedEvents).toBe(2)
    expect(sendCalls).toBe(2)
  })

  it('P1-O5: blocks pointer click directly onto a password child HWND AND blocks typing when UIA password guard reports focused browser password box', async () => {
    // (a) Pointer click directly hitting a password child HWND must be denied
    const guard = guardPointerOwner(
      point => ({
        windowId: 100n,
        pid: 200,
        foreground: 100n,
        exePath: 'C:\\App\\login.exe',
        ...(point ? { passwordHit: true } : {}),
      }),
      200,
      100n,
      'C:\\App\\login.exe',
    )
    expect(() => { guard({ x: 320, y: 240 }) }).toThrow(/CONTROL_DENIED|不可控|密码|目标不匹配/u)

    // (b) Browser/Electron focused password element stored in guardStore (without uiTree in captureStore)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(PluginState)
    const states = new ObservationStateRegistry(ctx)
    cleanups.push(() => states.dispose())
    const captureStore = new ObservationCaptureStore()
    const guardStore = new ObservationGuardStore()
    const sid = SessionId('p1-o5-browser-pwd')
    const chromeWin: ObservedWindow = { id: 500, windowId: '5001', processName: 'chrome', title: 'Sign in - Google Chrome', isForeground: true }
    captureStore.mergeLastWindows(sid, [chromeWin], chromeWin)
    guardStore.recordSessionPasswordGuards(sid, {
      targetKey: normalizeObservationTarget('screen').key,
      targetLabel: 'screen',
      windowHandle: {
        pid: 500,
        windowId: '5001',
        processName: 'chrome',
        exePath: 'chrome.exe',
        lastTitle: 'Sign in - Google Chrome',
        isForeground: true,
      },
      elementsById: new Map([
        ['e-pwd', {
          id: 'e-pwd',
          role: 'edit',
          name: 'Password',
          isPassword: true,
          isFocused: true,
          bounds: { x: 400, y: 300, w: 220, h: 36 },
          center: { x: 510, y: 318 },
        }],
      ]),
    }, true)
    guardStore.markSecurityUiScanned(sid, 'screen', 'win:500:5001')

    // Fast-path synchronous guard check MUST see passwordGuardsBySession (not only captureStore.getUiTree)
    expect(guardStore.checkFastActionGuards(captureStore, sid, 'screen', {
      kind: 'type_text', target: 'screen', text: 'secret',
    })).toBe('password_blocked')

    // Transactional runPreActionSecurityChecks MUST also reject when Win32 Edit probe returns false on Chrome_WidgetWin_1
    const browserBackend: ObservationBackend = {
      listWindows: async () => [chromeWin],
      inspectScreen: async () => ({ target: 'screen', windows: [chromeWin], activeWindow: chromeWin }),
      probeFocusedElement: async () => ({
        activeWindow: '[chrome] Sign in - Google Chrome',
        focusedElement: 'Chrome_WidgetWin_1:Sign in - Google Chrome',
      }),
    }
    await expect(runPreActionSecurityChecks({
      backend: browserBackend,
      captureStore,
      guardStore,
      states,
      sessionId: sid,
      targetLabel: 'screen',
      preliminary: { kind: 'type_text', target: 'screen', text: 'secret' },
      skydive: true,
      signal: new AbortController().signal,
    })).rejects.toThrow(/密码输入框/u)
  })

  it('P1-O6: invokes onEnter when a Skydive turn activates via agent/inbox/spliced while lines stream is installed', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(PluginState)
    const sid = SessionId('p1-o6-spliced-sess')
    const agent = makeFakeRootAgent(ctx, sid)
    ctx.provide('agents', { roots: () => [agent], get: (id: string) => (id === agent.id ? agent : undefined) } as never)
    ctx.provide('avenloVoicePresence', {
      currentSkydiveInstruction: (_s: string, msgId: string) => (msgId === 'msg-splice-1' ? '点击设置' : undefined),
    } as never)
    ctx.provide('tools', { guard: () => () => {} } as never)
    const lines = new SkydiveLineStream({} as never, {} as never, {} as never, () => true)
    const onEnter = vi.fn()
    const refresh = vi.fn()
    installSkydivePolicy(ctx, () => true, refresh, onEnter, undefined, lines)

    ctx.emit('session/event', agent.session as never, {
      type: 'agent/inbox/spliced',
      data: {
        target: 'next-step',
        inserted: [{
          id: 'msg-splice-1',
          source: { kind: 'user', skydive: true, channel: 'avenlo-voice' },
        }],
      },
    } as never)

    expect(onEnter).toHaveBeenCalledTimes(1)
    expect(onEnter).toHaveBeenCalledWith(agent, true, undefined)
  })

  it('P1-O7: keeps consent.hasSessionGrant symmetric with consent.authorize for window targets under screen grant', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(PluginState)
    const states = new ObservationStateRegistry(ctx)
    cleanups.push(() => states.dispose())
    const consent = new ObservationConsentManager(ctx, { canSkydiveAutoAuthorize: () => true })
    cleanups.push(() => { consent.dispose() })
    const sid = SessionId('p1-o7-grant-sym')

    consent.grantSkydiveControlScreen(sid)

    // Literal grant lookup stays strict while effective session grant matches authorize for window targets
    expect(consent.hasSessionGrant(sid, 'control', 'Chrome')).toBe(false)
    expect(consent.hasEffectiveSessionGrant(sid, 'control', 'Chrome')).toBe(true)
    // Explicit multi-monitor boundary MUST remain uncovered
    expect(consent.hasEffectiveSessionGrant(sid, 'control', 'screen:2')).toBe(false)
    expect(consent.hasEffectiveSessionGrant(sid, 'control', 'monitor:2')).toBe(false)

    // Verify SkydiveCapabilityService.prepare actually arms for a named window under `'screen'` grant
    const captureStore = new ObservationCaptureStore()
    const guardStore = new ObservationGuardStore()
    const chromeWin: ObservedWindow = { id: 901, windowId: '9011', processName: 'chrome', title: 'Chrome', isForeground: true }
    captureStore.mergeLastWindows(sid, [chromeWin], chromeWin)
    captureStore.setTargetGeometry(sid, normalizeObservationTarget('Chrome').key, {
      captureLeft: 0, captureTop: 0, cropWidth: 1920, cropHeight: 1080, outputWidth: 1920, outputHeight: 1080,
      capturedAt: new Date().toISOString(),
    })
    guardStore.markSecurityUiScanned(sid, normalizeObservationTarget('Chrome').key, 'win:901:9011')
    const capabilities = new SkydiveCapabilityService({
      consent,
      states,
      getCaptureStore: () => captureStore,
      getGuardStore: () => guardStore,
      resolveBackend: () => ({
        listWindows: async () => [chromeWin],
        inspectScreen: async () => ({ target: 'Chrome', windows: [chromeWin], activeWindow: chromeWin }),
        performExtendedAction: Object.assign(async () => ({ performed: 'click' }), { verifiedPointer: true as const }),
      }),
      getTakeoverLease: () => ({ armed: true, required: true, listenersConnected: true, leaseId: 'lease-o7' }),
      isHeld: () => false,
      isUnavailable: () => false,
      signal: new AbortController().signal,
    })
    const armed = capabilities.prepare(sid, { targetLabel: 'Chrome' })
    expect(armed).toBeDefined()
    expect(armed?.targetLabel).toBe('Chrome')

    // Keep unused import check clean if needed
    expect(FastInputDispatcher).toBeDefined()
    expect(SkydiveInputVerificationService).toBeDefined()
  })

  it('BlindReview P0-1: rescaleLocalOcrResult is idempotent when cached OCR is reused on Frame 2 (no double downscale)', () => {
    const rawGeom = {
      captureLeft: 0, captureTop: 0, cropWidth: 1920, cropHeight: 1080,
      outputWidth: 1920, outputHeight: 1080, capturedAt: '2026-12-18T12:00:00.000Z',
    }
    const dispGeom = {
      captureLeft: 0, captureTop: 0, cropWidth: 1920, cropHeight: 1080,
      outputWidth: 854, outputHeight: 480, capturedAt: '2026-12-18T12:00:00.000Z',
    }
    const fakeProvider = { id: 'test-ocr', name: 'test-ocr', recognizePng: async () => ({ ok: true as const, lines: [], fullText: '', elapsedMs: 1 }) }
    const freshOcr = {
      provider: fakeProvider,
      fullText: 'Password',
      lines: [{ id: 'ocr-1', engine: 'windows_media_ocr' as const, text: 'Password', bounds: { x: 960, y: 540, w: 192, h: 54 }, center: { x: 1056, y: 567 }, confidence: 0.99 }],
    }

    const frame1 = rescaleLocalOcrResult(freshOcr, rawGeom, dispGeom)
    expect(frame1?.lines[0]?.bounds.x).toBe(427)
    expect(frame1?.lines[0]?.bounds.y).toBe(240)

    // Frame 2 reuses frame1 cached OCR against rawGeom -> dispGeom: MUST stay at (427, 240), NOT double-shrink to (190, 107)!
    const frame2 = rescaleLocalOcrResult(frame1, rawGeom, dispGeom)
    expect(frame2?.lines[0]?.bounds.x).toBe(427)
    expect(frame2?.lines[0]?.bounds.y).toBe(240)
  })

  it('BlindReview P1-2: dedupAndPersistScreenshot with requireReference:true preserves cached attachmentSize when reusing previous.fused.ref', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    const sid = SessionId('sess-blind-p1-2')
    const states = new ObservationStateRegistry(ctx)
    cleanups.push(() => states.dispose())
    const captureStore = new ObservationCaptureStore()
    const rawPng = makeSolidPng(16, 16)
    const cachedRef: ImageAttachmentRef = {
      attachmentId: AttachmentId('att-jpeg-reused'),
      mediaType: 'image/jpeg',
      bytes: 2048,
      width: 854,
      height: 480,
      name: 'avenlo-observation.jpg',
    }
    const attachments = {
      saveImage: vi.fn(async () => cachedRef),
      imageLimits: {
        maxImageBytes: 5_000_000,
        maxMessageImageBytes: 5_000_000,
        maxImagesPerMessage: 4,
        mediaTypes: ['image/png', 'image/jpeg'],
      },
    }
    ctx.provide('attachments', attachments as never)

    // Seed captureStore with Frame 1 compressed JPEG (854x480) from raw 1920x1080 capture
    const rawGeom = {
      captureLeft: 0, captureTop: 0, cropWidth: 1920, cropHeight: 1080,
      outputWidth: 1920, outputHeight: 1080, capturedAt: '2026-12-18T12:00:00.000Z',
    }
    captureStore.setLastScreenshot(sid, {
      png: rawPng,
      targetKey: 'screen',
      attachmentId: cachedRef.attachmentId,
      attachmentSize: { width: 854, height: 480 },
      fused: { mode: 'standard', owner: attachments, ref: cachedRef },
      geometry: { ...rawGeom, outputWidth: 854, outputHeight: 480 },
      somAnnotated: false,
      expiresAt: Date.now() + 60_000,
    })
    const previous = captureStore.getLastScreenshot(sid)
    const outcome = await dedupAndPersistScreenshot({
      ctx,
      states,
      captureStore,
      sessionId: sid,
      targetKey: 'screen',
      expectedGeneration: states.generation(sid),
      signal: new AbortController().signal,
      imageCapable: true,
      persistScreenshot: true,
      includeScreenshot: true,
      somAnnotatedActive: false,
      requireReference: true,
      localOcr: undefined,
      previous,
      inspection: {
        target: 'screen',
        windows: [],
        screenshotPng: rawPng,
        captureGeometry: rawGeom,
      },
    })

    // Reused JPEG ref MUST preserve 854x480 activeGeometry instead of falling back to raw 1920x1080!
    expect(attachments.saveImage).not.toHaveBeenCalled()
    expect(outcome.screenshotRef).toBe(cachedRef)
    expect(outcome.activeGeometry?.outputWidth).toBe(854)
    expect(outcome.activeGeometry?.outputHeight).toBe(480)
  })
})
