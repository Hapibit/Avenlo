import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { spawn } from 'node:child_process'
import { Context } from '@deepseek-ai/cordis'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { SessionId } from '@deepseek-ai/dsh-session'
import { PluginState } from '@deepseek-ai/dsh-plugin-state'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { alignedOcrLinesForGeometry } from '../src/capture-geometry-utils.ts'
import { ObservationCaptureStore } from '../src/capture-store.ts'
import { ObservationConsentManager } from '../src/consent.ts'
import { attachFrameOcr, commitAtomicFrame, commitZoomPreviewFrame } from '../src/frame-snapshot.ts'
import { InFlightControlRedirector } from '../src/in-flight-redirect.ts'
import { createDualLayerOcrService } from '../src/ocr-pipeline.ts'
import { extractSkydiveAnchors } from '../src/skydive-anchors.ts'
import { SkydiveCapabilityService } from '../src/skydive-capability.ts'
import {
  dispatchDirectNamedTargetClick,
  mirrorInspectedWindowToCaptureStore,
} from '../src/skydive-direct-reflex.ts'
import { captureFusedPostActionScreenshot } from '../src/skydive-fast-act.ts'
import { FastInputDispatcher } from '../src/skydive-fast-input.ts'
import { SkydiveInputVerificationService } from '../src/skydive-input-verify.ts'
import { tryExecuteSkydiveFastToolAction } from '../src/skydive-three-plane.ts'
import { recordInspectionSecurityGuards, resolveSecurityWindowIdentity } from '../src/skydive-security.ts'
import { ObservationStateRegistry } from '../src/state.ts'
import { ObservationGuardStore } from '../src/tools-verify.ts'
import type { CaptureGeometry, ObservationBackend, OcrProvider } from '../src/types.ts'

/** Build a minimal PNG header with explicit IHDR width/height and distinct payload byte for SHA-256 tests. */
function makePngWithDimensions(width: number, height: number, tag = 1): Uint8Array {
  const bytes = new Uint8Array(40)
  // PNG signature
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  // IHDR chunk length (13) + 'IHDR'
  bytes.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8)
  const view = new DataView(bytes.buffer)
  view.setUint32(16, width, false)
  view.setUint32(20, height, false)
  bytes[24] = 8 // bit depth
  bytes[25] = 6 // RGBA
  bytes[36] = tag
  return bytes
}

describe('Root-cause Observation & OCR fixes (P0-2, P0-3, P1-1, P1-3)', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    vi.restoreAllMocks()
    while (cleanups.length > 0) await cleanups.pop()?.()
  })

  it('P0-2: cross-resolution SHA-256 does not fabricate changed=true, and commitZoomPreviewFrame never overwrites lastScreenshot', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    ctx.provide('attachments', {
      saveImage: async () => ({
        attachmentId: AttachmentId('att-p02-post'),
        mediaType: 'image/png' as const,
        bytes: 40,
        width: 896,
        height: 504,
      }),
    } as never)

    const sid = SessionId('sess-obs-p02')
    const store = new ObservationCaptureStore()
    const png1280 = makePngWithDimensions(1280, 720, 1)
    const png896 = makePngWithDimensions(896, 504, 1)
    const geo1280: CaptureGeometry = {
      captureLeft: 0, captureTop: 0, cropWidth: 1920, cropHeight: 1080,
      outputWidth: 1280, outputHeight: 720, capturedAt: new Date().toISOString(),
    }
    const geo896: CaptureGeometry = {
      captureLeft: 0, captureTop: 0, cropWidth: 1920, cropHeight: 1080,
      outputWidth: 896, outputHeight: 504, capturedAt: new Date().toISOString(),
    }

    commitAtomicFrame(store, sid, { targetKey: 'screen', geometry: geo1280, png: png1280 })

    // Zoom preview MUST go into dedicated zoom cache without wiping main targetKey / lastScreenshot.
    const zoomPng = makePngWithDimensions(400, 300, 9)
    commitZoomPreviewFrame(store, sid, zoomPng, {
      attachmentId: 'zoom-att',
      geometry: {
        captureLeft: 100, captureTop: 100, cropWidth: 400, cropHeight: 300,
        outputWidth: 400, outputHeight: 300, capturedAt: new Date().toISOString(),
      },
    })
    expect(store.getLastScreenshot(sid)?.targetKey).toBe('screen')
    expect(store.getLastScreenshot(sid)?.geometry).toEqual(geo1280)
    expect(store.getLastZoomScreenshot(sid)?.attachmentId).toBe('zoom-att')

    // Cross-resolution post capture (1280x720 prior vs 896x504 post) MUST return unknown instead of false changed=true.
    const verify = new SkydiveInputVerificationService({
      ctx,
      resolveBackend: () => ({
        listWindows: async () => [],
        inspectScreen: async () => ({ target: 'screen', screenshotPng: png896, captureGeometry: geo896, windows: [] }),
      }),
      getCaptureStore: () => store,
      getGuardStore: () => undefined,
    })
    const out = await verify.schedule({
      requestId: 'req-cross-res',
      sessionId: sid,
      targetLabel: 'screen',
      actionKind: 'click',
      deliveredAt: performance.now(),
      settleMs: 0,
      fusedScreenshotMode: 'cruise',
      signal: new AbortController().signal,
    }).promise
    expect(out).toMatchObject({ status: 'unknown', reason: 'verification_unavailable' })
  })

  it('P0-3: LiveVision 1568px background tick preserves 896x504 active geometry on static bounds and clears stale geometry when window moves', () => {
    const sid = SessionId('sess-obs-p03')
    const store = new ObservationCaptureStore()
    const geo896: CaptureGeometry = {
      captureLeft: 100, captureTop: 50, cropWidth: 1600, cropHeight: 900,
      outputWidth: 896, outputHeight: 504, pid: 500, hwnd: 1234, capturedAt: new Date().toISOString(),
    }
    const png896 = makePngWithDimensions(896, 504, 1)
    commitAtomicFrame(store, sid, {
      targetKey: 'screen',
      geometry: geo896,
      png: png896,
      attachmentId: 'model-att-896',
    })

    // Background LiveVision tick at 1568x882 with SAME physical bounds MUST NOT overwrite 896x504 geometry or screenshot.
    const geo1568Same: CaptureGeometry = {
      captureLeft: 100, captureTop: 50, cropWidth: 1600, cropHeight: 900,
      outputWidth: 1568, outputHeight: 882, pid: 500, hwnd: 1234, capturedAt: new Date().toISOString(),
    }
    mirrorInspectedWindowToCaptureStore(store, sid, {
      target: 'screen',
      captureGeometry: geo1568Same,
      screenshotPng: makePngWithDimensions(1568, 882, 2),
      windows: [],
    }, { backgroundOnly: true })
    expect(store.getGeometry(sid, 'screen')).toEqual(geo896)
    expect(store.getLastScreenshot(sid)?.attachmentId).toBe('model-att-896')

    // Background LiveVision tick when physical window MOVED while model holds an older frame MUST clear stale geometry.
    const genBeforeMove = store.perceptionGeneration(sid)
    const demoWin = { id: 500, windowId: '1234', title: 'Demo', processName: 'demo.exe', exePath: 'C:\\demo.exe', isForeground: true }
    store.setSessionUiTree(sid, 'screen', 'screen', {
      windowTitle: 'Demo', processName: 'demo.exe', pid: 500, windowId: '1234',
      coordinateSpace: 'screen', truncated: false, visitedCount: 1, elapsedMs: 1,
      elements: [{ id: 'e1', role: 'Button', name: '确认', bounds: { x: 100, y: 100, w: 80, h: 30 } }],
    }, demoWin)
    const geo1568Moved: CaptureGeometry = {
      captureLeft: 400, captureTop: 200, cropWidth: 1600, cropHeight: 900,
      outputWidth: 1568, outputHeight: 882, pid: 500, hwnd: 1234, capturedAt: new Date().toISOString(),
    }
    const tick1 = mirrorInspectedWindowToCaptureStore(store, sid, {
      target: 'screen',
      captureGeometry: geo1568Moved,
      screenshotPng: makePngWithDimensions(1568, 882, 3),
      windows: [],
    }, { backgroundOnly: true })
    expect(tick1.geometryInvalidated).toBe(true)
    expect(store.getGeometry(sid, 'screen')).toBeUndefined()
    expect(store.getUiTree(sid)).toBeUndefined()
    expect(store.perceptionGeneration(sid)).toBeGreaterThan(genBeforeMove)

    // Tick-2 (500ms later) MUST STILL refuse to overwrite the active 896px model frame with 1568px geometry/PNG.
    const tick2 = mirrorInspectedWindowToCaptureStore(store, sid, {
      target: 'screen',
      captureGeometry: geo1568Moved,
      screenshotPng: makePngWithDimensions(1568, 882, 4),
      windows: [],
    }, { backgroundOnly: true })
    expect(tick2.geometryInvalidated).toBe(true)
    expect(store.getGeometry(sid, 'screen')).toBeUndefined()
    expect(store.getLastScreenshot(sid)?.attachmentId).toBe('model-att-896')
  })

  it('P1-1: Skydive vision fused capture skips full-screen OCR, mismatched OCR dims are rejected, OCR worker recycles on timeout/abort with cooldown, and local-pdf-ocr.mjs supersedes stale PNG queue items', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    ctx.provide('attachments', {
      saveImage: async () => ({
        attachmentId: AttachmentId('att-p11'),
        mediaType: 'image/png' as const,
        bytes: 40,
        width: 896,
        height: 504,
      }),
    } as never)

    const sid = SessionId('sess-obs-p11')
    const store = new ObservationCaptureStore()
    const recognizePng = vi.fn(async () => ({ ok: true as const, engine: 'paddle_ocr_v5_onnx' as const, elapsedMs: 10, fullText: 'ok', lines: [] }))
    const ocrProvider: OcrProvider = { id: 'mock-ocr', recognizePng }
    const geo896: CaptureGeometry = {
      captureLeft: 0, captureTop: 0, cropWidth: 1920, cropHeight: 1080,
      outputWidth: 896, outputHeight: 504, capturedAt: new Date().toISOString(),
    }

    await captureFusedPostActionScreenshot({
      ctx,
      startedAt: performance.now(),
      sessionId: sid,
      backend: {
        listWindows: async () => [],
        inspectScreen: async () => ({ target: 'screen', screenshotPng: makePngWithDimensions(896, 504, 5), captureGeometry: geo896, windows: [] }),
      },
      captureStore: store,
      skydive: true,
      ocrProvider,
      targetLabel: 'screen',
      actionKind: 'click',
      mode: 'cruise',
      settleMs: 0,
      signal: new AbortController().signal,
    })
    expect(recognizePng).not.toHaveBeenCalled()

    // Mismatched OCR coordinateWidth/Height MUST be rejected by alignedOcrLinesForGeometry and extractSkydiveAnchors.
    const ocrLines = [{ id: 'o-mismatch', text: '设置', bounds: { x: 100, y: 100, w: 80, h: 30 }, center: { x: 140, y: 115 }, confidence: 0.99, engine: 'paddle_ocr_v5_onnx' as const }]
    expect(alignedOcrLinesForGeometry(
      { provider: ocrProvider, lines: ocrLines, fullText: '设置', coordinateWidth: 1568, coordinateHeight: 882 },
      geo896,
      geo896,
    )).toBeUndefined()
    expect(extractSkydiveAnchors({
      geometry: geo896,
      ocrLines,
      ocrCoordinateSize: { width: 1568, height: 882 },
    })).toEqual([])

    // DualLayerOcrService recycles Paddle worker on abort & timeout and enters cooldown on timeout.
    const tempDir = mkdtempSync(join(tmpdir(), 'avenlo-ocr-rc-'))
    cleanups.push(() => { rmSync(tempDir, { recursive: true, force: true }) })
    mkdirSync(join(tempDir, 'runtime'), { recursive: true })
    mkdirSync(join(tempDir, 'models'), { recursive: true })
    const fakeScript = join(tempDir, 'fake-worker.mjs')
    writeFileSync(fakeScript, '// placeholder')

    const kills: ReturnType<typeof vi.fn>[] = []
    const spawnPaddleWorker = vi.fn(() => {
      const proc = new EventEmitter()
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const kill = vi.fn(() => { proc.emit('exit', 1, null); return true })
      kills.push(kill)
      Object.assign(proc, { stdin, stdout, stderr, kill, unref: vi.fn(), killed: false })
      return proc as never
    })
    const svc = createDualLayerOcrService({
      platform: 'linux',
      runtimeDirectory: join(tempDir, 'runtime'),
      modelDirectory: join(tempDir, 'models'),
      paddleWorkerScriptPath: fakeScript,
      layer2TimeoutMs: 500,
      spawnPaddleWorker,
    })
    cleanups.push(() => { svc.dispose() })

    // 1. Caller abort recycles worker immediately (without cooldown).
    const abortCtrl = new AbortController()
    const abortRun = svc.recognizePng(makePngWithDimensions(100, 100, 1), abortCtrl.signal)
    await vi.waitFor(() => { expect(spawnPaddleWorker).toHaveBeenCalledTimes(1) })
    abortCtrl.abort(new Error('cancel_ocr'))
    await expect(abortRun).rejects.toThrow()
    expect(kills[0]).toHaveBeenCalled()

    // 2. Timeout recycles worker AND enters cooldown so immediate next call returns ocr_worker_unavailable without respawning.
    const timeoutOut = await svc.recognizePng(makePngWithDimensions(100, 100, 2), new AbortController().signal)
    expect(timeoutOut).toMatchObject({ ok: false, reason: 'ocr_recognition_timeout' })
    expect(spawnPaddleWorker).toHaveBeenCalledTimes(2)
    expect(kills[1]).toHaveBeenCalled()
    const cooldownOut = await svc.recognizePng(makePngWithDimensions(100, 100, 3), new AbortController().signal)
    expect(cooldownOut).toMatchObject({ ok: false, reason: 'ocr_worker_unavailable' })
    expect(spawnPaddleWorker).toHaveBeenCalledTimes(2)

    // 3. Real local-pdf-ocr.mjs persistent worker supersedes unstarted recognize_png frames.
    const workerPath = resolve('packages/avenlo/knowledge/assets/local-pdf-ocr.mjs')
    const child = spawn(process.execPath, [workerPath, '--persistent', '--ndjson'], { stdio: ['pipe', 'pipe', 'pipe'] })
    cleanups.push(() => { try { child.kill() } catch {} })
    const replies: Array<Record<string, unknown>> = []
    let buf = ''
    child.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8')
      const lines = buf.split('\n')
      buf = lines.pop() ?? ''
      for (const line of lines) {
        if (line.trim()) replies.push(JSON.parse(line) as Record<string, unknown>)
      }
    })
    // Send 3 frames back-to-back while worker processes #1 (missing runtime); #2 MUST be superseded by #3.
    const badPng = Buffer.from('not-a-png').toString('base64')
    child.stdin.write(`${JSON.stringify({ id: 'q1', op: 'recognize_png', pngBase64: badPng })}\n`)
    child.stdin.write(`${JSON.stringify({ id: 'q2', op: 'recognize_png', pngBase64: badPng })}\n`)
    child.stdin.write(`${JSON.stringify({ id: 'q3', op: 'recognize_png', pngBase64: badPng })}\n`)
    child.stdin.write(`${JSON.stringify({ op: 'shutdown' })}\n`)
    await vi.waitFor(() => { expect(replies.length).toBeGreaterThanOrEqual(3) }, { timeout: 5_000 })
    const r2 = replies.find(r => r.id === 'q2')
    expect(r2).toMatchObject({ id: 'q2', ok: false, reason: 'ocr_superseded' })
  })

  it('P1-3: capture-store invalidates in-flight OCR unconditionally, bumps perceptionGeneration on new frames/UI trees, and direct-reflex verifies & invalidates stale capability', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    ctx.provide('attachments', {
      saveImage: async () => ({
        attachmentId: AttachmentId('att-p13-post'),
        mediaType: 'image/png' as const,
        bytes: 40,
        width: 896,
        height: 504,
      }),
    } as never)

    const sid = SessionId('sess-obs-p13')
    const store = new ObservationCaptureStore()
    const pngBefore = makePngWithDimensions(896, 504, 1)
    const pngAfter = makePngWithDimensions(896, 504, 2)
    const geo: CaptureGeometry = {
      captureLeft: 0, captureTop: 0, cropWidth: 1920, cropHeight: 1080,
      outputWidth: 896, outputHeight: 504, pid: 777, hwnd: 888, capturedAt: new Date().toISOString(),
    }

    // 1. invalidateSessionScreenshotOcr MUST invalidate entry identity even when localOcr/fused are not attached yet.
    const gen0 = store.perceptionGeneration(sid)
    commitAtomicFrame(store, sid, { targetKey: 'screen', geometry: geo, png: pngBefore })
    const genAfterCommit = store.perceptionGeneration(sid)
    expect(genAfterCommit).toBeGreaterThan(gen0)
    const pendingShot = store.getLastScreenshot(sid)!
    expect(pendingShot.localOcr).toBeUndefined()
    expect(pendingShot.fused).toBeUndefined()
    store.invalidateSessionScreenshotOcr(sid)
    expect(attachFrameOcr(store, sid, pendingShot, {
      provider: { id: 'p', recognizePng: async () => ({ ok: false, elapsedMs: 0, fullText: '', lines: [] }) },
      lines: [],
      fullText: 'stale',
    })).toBe(false)

    // 2. Identical screenshot bytes do NOT spuriously bump perceptionGeneration; new bytes DO bump; UI tree changes DO bump.
    const genSame = store.perceptionGeneration(sid)
    store.setLastScreenshot(sid, { png: new Uint8Array(pngBefore), targetKey: 'screen', geometry: geo, expiresAt: Date.now() + 60_000 })
    expect(store.perceptionGeneration(sid)).toBe(genSame)
    store.setLastScreenshot(sid, { png: pngAfter, targetKey: 'screen', geometry: geo, expiresAt: Date.now() + 60_000 })
    expect(store.perceptionGeneration(sid)).toBeGreaterThan(genSame)

    const genBeforeTree = store.perceptionGeneration(sid)
    store.setSessionUiTree(sid, 'screen', 'screen', {
      windowTitle: 'Demo', processName: 'demo.exe', pid: 777, windowId: '888',
      coordinateSpace: 'screen', truncated: false, visitedCount: 1, elapsedMs: 1,
      elements: [{ id: 'e1', role: 'Button', name: '确认', bounds: { x: 100, y: 100, w: 80, h: 30 } }],
    })
    const genAfterTree = store.perceptionGeneration(sid)
    expect(genAfterTree).toBeGreaterThan(genBeforeTree)
    store.deleteUiTree(sid)
    expect(store.perceptionGeneration(sid)).toBeGreaterThan(genAfterTree)

    // 3. Direct-reflex checks cap.targetKey mismatch AND runs post-action verification that invalidates stale capability.
    await ctx.plugin(PluginState)
    const states = new ObservationStateRegistry(ctx)
    cleanups.push(() => states.dispose())
    const consent = new ObservationConsentManager(ctx, { canSkydiveAutoAuthorize: () => true })
    consent.grantSkydiveObserveScreen(sid)
    consent.grantSkydiveControlScreen(sid)
    const guardStore = new ObservationGuardStore()
    const redirector = new InFlightControlRedirector()
    const performExtendedAction = Object.assign(
      vi.fn(async () => ({ performed: 'click', fastMouse: true, deliveryMode: 'foreground' as const, observedCursorX: 140, observedCursorY: 115 })),
      { verifiedPointer: true as const },
    )
    const backend: ObservationBackend & { readonly performExtendedAction: typeof performExtendedAction } = {
      listWindows: async () => [],
      inspectScreen: async () => ({ target: 'screen', screenshotPng: pngAfter, captureGeometry: geo, windows: [] }),
      performExtendedAction,
    }
    const capabilities = new SkydiveCapabilityService({
      consent,
      states,
      getCaptureStore: () => store,
      getGuardStore: () => guardStore,
      getTakeoverLease: () => ({ leaseId: 'lease-1', armed: true, required: false, listenersConnected: true }),
      resolveBackend: () => backend,
      isHeld: () => false,
      isUnavailable: () => false,
      signal: new AbortController().signal,
    })
    let sceneChangedCount = 0
    const verification = new SkydiveInputVerificationService({
      ctx,
      resolveBackend: () => backend,
      getCaptureStore: () => store,
      getGuardStore: () => guardStore,
      onSceneChanged: (sessionId) => {
        sceneChangedCount += 1
        capabilities.invalidate(sessionId)
      },
    })
    const fastInput = new FastInputDispatcher({
      capabilities,
      verification,
      consent,
      getCaptureStore: () => store,
      getGuardStore: () => guardStore,
      resolveBackend: () => backend,
      redirector,
      isHeld: () => false,
      isUnavailable: () => false,
      platform: 'win32',
    })

    // Prepare screenshot (pngBefore), windows, security coverage, and UI tree with "确认" button.
    const demoWin = { id: 777, windowId: '888', title: 'Demo', processName: 'demo.exe', exePath: 'C:\\demo.exe', isForeground: true }
    store.setLastWindows(sid, [demoWin])
    commitAtomicFrame(store, sid, { targetKey: 'screen', geometry: geo, png: pngBefore })
    const demoTree = {
      windowTitle: 'Demo', processName: 'demo.exe', pid: 777, windowId: '888',
      coordinateSpace: 'screen' as const, truncated: false, visitedCount: 1, elapsedMs: 1,
      elements: [{ id: 'e1', role: 'Button', name: '确认', bounds: { x: 100, y: 100, w: 80, h: 30 } }],
    }
    store.setSessionUiTree(sid, 'screen', 'screen', demoTree, demoWin)
    const screenWinId = resolveSecurityWindowIdentity({
      captureStore: store, sessionId: sid, targetKey: 'screen', targetLabel: 'screen', observedWindow: demoWin,
    })
    recordInspectionSecurityGuards({
      guardStore, sessionId: sid, targetKey: 'screen', targetLabel: 'screen',
      activeWindowId: screenWinId, sanitizedTree: demoTree, activeWindow: demoWin, captureGeometry: geo,
      targetMismatch: false, hasUiQuery: false,
    })
    const cap = capabilities.prepare(sid, { targetLabel: 'screen' })
    expect(cap).toBeDefined()

    // Mismatched window capability MUST delegate with stale_target when screen target is requested.
    const notepadGeo: CaptureGeometry = { ...geo, pid: 999, hwnd: 999 }
    commitAtomicFrame(store, sid, { targetKey: 'notepad', geometry: notepadGeo, png: pngBefore })
    const notepadWinId = resolveSecurityWindowIdentity({
      captureStore: store, sessionId: sid, targetKey: 'notepad', targetLabel: 'Notepad',
    })
    recordInspectionSecurityGuards({
      guardStore, sessionId: sid, targetKey: 'notepad', targetLabel: 'Notepad',
      activeWindowId: notepadWinId, sanitizedTree: { ...demoTree, pid: 999, windowId: '999' },
      captureGeometry: notepadGeo, targetMismatch: false, hasUiQuery: false,
    })
    const notepadCap = capabilities.prepare(sid, { targetLabel: 'Notepad', requireSecurityCoverage: false })
    expect(notepadCap?.targetKey).toBe('window:notepad')
    // Active screen click with Notepad capability must reject target mismatch instead of firing on wrong target.
    commitAtomicFrame(store, sid, { targetKey: 'screen', geometry: geo, png: pngBefore })
    store.setSessionUiTree(sid, 'screen', 'screen', demoTree, demoWin)
    const mismatchOut = await dispatchDirectNamedTargetClick(
      {
        consent, captureStore: store, resolveBackend: () => backend, redirector,
        isHeld: () => false, isUnavailable: () => false, snapLiveVision: () => {},
        fastInput, capabilities, platform: 'win32',
      },
      sid,
      { kind: 'click_target', targetLabel: '确认' },
    )
    expect(mismatchOut).toMatchObject({ handled: false, delegate: true, reason: 'stale_target' })
    expect(performExtendedAction).not.toHaveBeenCalled()

    // Now prepare matching screen capability -> direct click executes AND verification invalidates stale capability.
    const matchedCap = capabilities.prepare(sid, { targetLabel: 'screen' })
    expect(matchedCap?.targetKey).toBe('screen')

    const clickOut = await dispatchDirectNamedTargetClick(
      {
        consent, captureStore: store, resolveBackend: () => backend, redirector,
        isHeld: () => false, isUnavailable: () => false, snapLiveVision: () => {},
        fastInput, capabilities, platform: 'win32',
      },
      sid,
      { kind: 'click_target', targetLabel: '确认' },
    )
    expect(clickOut).toMatchObject({ handled: true, performed: 'click', snappedTo: '确认' })
    await vi.waitFor(() => { expect(sceneChangedCount).toBe(1) })
    expect(capabilities.get(sid)).toBeUndefined()
  })

  it('Review regressions: UIA unchanged + changed same-res SHA-256 still detects scene change, Turn-1 1280px matches prior dim, R2 snake_case zoom_id validates geometry, and local-pdf-ocr.mjs enforces 16-job PDF cap', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    ctx.provide('attachments', {
      saveImage: async (input: { readonly bytes?: Uint8Array; readonly width?: number; readonly height?: number }) => ({
        attachmentId: AttachmentId(`att-rev-${String(input.width ?? 0)}x${String(input.height ?? 0)}`),
        mediaType: 'image/png' as const,
        bytes: input.bytes?.byteLength ?? 40,
        width: input.width ?? 1280,
        height: input.height ?? 720,
      }),
    } as never)

    // 1. UIA probe returns unchanged window/focus while same-resolution fused PNG changed -> 'mad-and-uia' + onSceneChanged.
    const sid = SessionId('sess-obs-rev-1')
    const store = new ObservationCaptureStore()
    const geo896: CaptureGeometry = {
      captureLeft: 0, captureTop: 0, cropWidth: 1920, cropHeight: 1080,
      outputWidth: 896, outputHeight: 504, pid: 111, hwnd: 222, capturedAt: new Date().toISOString(),
    }
    commitAtomicFrame(store, sid, { targetKey: 'screen', geometry: geo896, png: makePngWithDimensions(896, 504, 1) })
    let onSceneChangedCalls = 0
    const uiaAndShaVerify = new SkydiveInputVerificationService({
      ctx,
      resolveBackend: () => ({
        listWindows: async () => [],
        inspectScreen: async () => ({ target: 'screen', screenshotPng: makePngWithDimensions(896, 504, 2), captureGeometry: geo896, windows: [] }),
        probeFocusedElement: async () => ({
          activeWindow: '[demo.exe] Demo',
          focusedElement: 'Button:SameButton',
        }),
      }),
      getCaptureStore: () => store,
      getGuardStore: () => undefined,
      onSceneChanged: () => { onSceneChangedCalls += 1 },
    })
    const uiaShaOut = await uiaAndShaVerify.schedule({
      requestId: 'req-uia-sha',
      sessionId: sid,
      targetLabel: 'screen',
      actionKind: 'click',
      deliveredAt: performance.now(),
      settleMs: 0,
      fusedScreenshotMode: 'cruise',
      baseline: { activeWindow: '[demo.exe] Demo', focusedElement: 'Button:SameButton' },
      signal: new AbortController().signal,
    }).promise
    expect(uiaShaOut).toMatchObject({ status: 'verified', changed: true, verificationSource: 'mad-and-uia' })
    expect(onSceneChangedCalls).toBe(1)

    // 2. Turn-1 1280px initial frame -> tryExecuteSkydiveFastToolAction requests maxDimension=1280 and gets verified changed=true.
    await ctx.plugin(PluginState)
    const states = new ObservationStateRegistry(ctx)
    cleanups.push(() => states.dispose())
    const consent = new ObservationConsentManager(ctx, { canSkydiveAutoAuthorize: () => true })
    consent.grantSkydiveObserveScreen(sid)
    consent.grantSkydiveControlScreen(sid)
    const guardStore = new ObservationGuardStore()
    const redirector = new InFlightControlRedirector()
    const geo1280: CaptureGeometry = {
      captureLeft: 0, captureTop: 0, cropWidth: 1920, cropHeight: 1080,
      outputWidth: 1280, outputHeight: 720, pid: 111, hwnd: 222, capturedAt: new Date().toISOString(),
    }
    const inspectedMaxDims: Array<number | undefined> = []
    const performExtendedAction = Object.assign(
      vi.fn(async () => ({ performed: 'click', fastMouse: true, deliveryMode: 'foreground' as const, observedCursorX: 200, observedCursorY: 200 })),
      { verifiedPointer: true as const },
    )
    const turn1Backend: ObservationBackend & { readonly performExtendedAction: typeof performExtendedAction } = {
      listWindows: async () => [],
      inspectScreen: async (opts) => {
        inspectedMaxDims.push(opts?.maxDimension)
        const dim = opts?.maxDimension ?? 896
        const h = dim === 1280 ? 720 : 504
        return {
          target: 'screen',
          screenshotPng: makePngWithDimensions(dim, h, 9),
          captureGeometry: { ...geo1280, outputWidth: dim, outputHeight: h },
          windows: [],
        }
      },
      performExtendedAction,
    }
    commitAtomicFrame(store, sid, { targetKey: 'screen', geometry: geo1280, png: makePngWithDimensions(1280, 720, 1) })
    const demoWin = { id: 111, windowId: '222', title: 'Demo', processName: 'demo.exe', exePath: 'C:\\demo.exe', isForeground: true }
    store.setLastWindows(sid, [demoWin])
    const demoTree = {
      windowTitle: 'Demo', processName: 'demo.exe', pid: 111, windowId: '222',
      coordinateSpace: 'screen' as const, truncated: false, visitedCount: 1, elapsedMs: 1,
      elements: [{ id: 'e1', role: 'Button', name: '确认', bounds: { x: 180, y: 180, w: 60, h: 40 } }],
    }
    store.setSessionUiTree(sid, 'screen', 'screen', demoTree, demoWin)
    const screenWinId = resolveSecurityWindowIdentity({ captureStore: store, sessionId: sid, targetKey: 'screen', targetLabel: 'screen', observedWindow: demoWin })
    recordInspectionSecurityGuards({
      guardStore, sessionId: sid, targetKey: 'screen', targetLabel: 'screen',
      activeWindowId: screenWinId, sanitizedTree: demoTree, activeWindow: demoWin, captureGeometry: geo1280,
      targetMismatch: false, hasUiQuery: false,
    })
    const capabilities = new SkydiveCapabilityService({
      consent, states, getCaptureStore: () => store, getGuardStore: () => guardStore,
      getTakeoverLease: () => ({ leaseId: 'lease-t1', armed: true, required: false, listenersConnected: true }),
      resolveBackend: () => turn1Backend, isHeld: () => false, isUnavailable: () => false, signal: new AbortController().signal,
    })
    expect(capabilities.prepare(sid, { targetLabel: 'screen' })).toBeDefined()
    const turn1Verify = new SkydiveInputVerificationService({
      ctx, resolveBackend: () => turn1Backend, getCaptureStore: () => store, getGuardStore: () => guardStore,
    })
    const fastInput = new FastInputDispatcher({
      capabilities, verification: turn1Verify, consent, getCaptureStore: () => store, getGuardStore: () => guardStore,
      resolveBackend: () => turn1Backend, redirector, isHeld: () => false, isUnavailable: () => false, platform: 'win32',
    })
    const fastToolOut = await tryExecuteSkydiveFastToolAction({
      sessionId: sid,
      fastInput,
      capabilities,
      captureStore: store,
      guardStore,
      states,
      raw: { action: 'click', target: 'screen', x: 200, y: 200 },
      preliminary: { kind: 'click', target: 'screen', x: 200, y: 200, button: 'left' },
      preliminaryTarget: 'screen',
      stepMeta: [{ raw: { action: 'click', target: 'screen', x: 200, y: 200 } }],
      fastControl: { mouseSpeed: 'instant', cornerFailSafe: false, dryRun: false },
      fusedScreenshotMode: 'cruise',
    })
    expect(fastToolOut.kind).toBe('handled')
    expect(inspectedMaxDims).toContain(1280)
    if (fastToolOut.kind === 'handled') {
      expect(fastToolOut.receipt.postActionDiff).toMatchObject({ changed: true, verificationSource: 'mad' })
    }

    // 3. R2 buildControlRiskContext honors snake_case from_zoom / zoom_id and validates zoom geometry against requested zoom_id.
    const mainPng = makePngWithDimensions(896, 504, 11)
    const zoomPng = makePngWithDimensions(400, 300, 22)
    const zoomGeo: CaptureGeometry = {
      captureLeft: 100, captureTop: 100, cropWidth: 400, cropHeight: 300,
      outputWidth: 400, outputHeight: 300, capturedAt: new Date().toISOString(),
    }
    commitAtomicFrame(store, sid, { targetKey: 'screen', geometry: geo896, png: mainPng })
    store.setZoomGeometries(sid, 'screen', 'zoom-valid', zoomGeo)
    commitZoomPreviewFrame(store, sid, zoomPng, { attachmentId: 'att-zoom-valid', geometry: zoomGeo })

    const zoomCtxMatch = guardStore.buildControlRiskContext({
      captureStore: store,
      states,
      sessionId: sid,
      raw: { action: 'click', target: 'screen', from_zoom: true, zoom_id: 'zoom-valid', x: 200, y: 150 },
      stepMeta: [{
        raw: { action: 'click', target: 'screen', from_zoom: true, zoom_id: 'zoom-valid', x: 200, y: 150 },
        fromZoom: true,
        zoomId: 'zoom-valid',
      }],
      fallbackTargetLabel: 'screen',
    })
    expect(zoomCtxMatch.screenshotPng).toEqual(zoomPng)

    const zoomCtxStale = guardStore.buildControlRiskContext({
      captureStore: store,
      states,
      sessionId: sid,
      raw: { action: 'click', target: 'screen', zoom_id: 'zoom-missing', x: 200, y: 150 },
      stepMeta: [{
        raw: { action: 'click', target: 'screen', zoom_id: 'zoom-missing', x: 200, y: 150 },
        zoomId: 'zoom-missing',
      }],
      fallbackTargetLabel: 'screen',
    })
    expect(zoomCtxStale.screenshotPng).toEqual(mainPng)

    // 4. local-pdf-ocr.mjs enforces 16-entry PDF queue cap with reason+failure and flushes replies before exit.
    const workerPath = resolve('packages/avenlo/knowledge/assets/local-pdf-ocr.mjs')
    const child = spawn(process.execPath, [workerPath, '--persistent', '--ndjson'], { stdio: ['pipe', 'pipe', 'pipe'] })
    cleanups.push(() => { try { child.kill() } catch {} })
    const replies: Array<Record<string, unknown>> = []
    let buf = ''
    child.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8')
      const lines = buf.split('\n')
      buf = lines.pop() ?? ''
      for (const line of lines) {
        if (line.trim()) replies.push(JSON.parse(line) as Record<string, unknown>)
      }
    })
    const exitPromise = new Promise<number | null>((resolveExit) => {
      child.once('exit', (code) => { resolveExit(code) })
    })
    const batchLines: string[] = []
    for (let i = 0; i < 20; i += 1) {
      batchLines.push(JSON.stringify({ id: `pdf-${i}`, op: 'recognize', pdfPath: join(tmpdir(), `missing-${i}.pdf`) }))
    }
    batchLines.push(JSON.stringify({ op: 'shutdown' }))
    child.stdin.write(`${batchLines.join('\n')}\n`)
    await exitPromise
    expect(replies.some(r => r.reason === 'ocr_queue_full' && r.failure === 'OCR worker queue is full.')).toBe(true)
    expect(replies.length).toBeGreaterThanOrEqual(20)
  })
})
