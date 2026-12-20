import { describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ObservationCaptureStore } from '../src/capture-store.ts'
import { normalizeObservationTarget } from '../src/consent.ts'
import {
  buildSkydiveSkillCandidate,
  canChainNextStreamStep,
  extractSkydiveAnchors,
} from '../src/skydive-anchors.ts'
import { buildAnnotationCoDriveEvent, sameCoDriveAnnotation } from '../src/skydive-annotations.ts'
import { SkydiveContinuousDriver } from '../src/skydive-continuous-driver.ts'
import { getFreshStandardFrame } from '../src/frame-snapshot.ts'
import {
  dispatchDirectNamedTargetClick,
  dispatchOmniFastAction,
  mirrorInspectedWindowToCaptureStore,
  prewarmDirectSkydivePerception,
  resolveActiveReflexTarget,
  snapNormPointToUiTarget,
} from '../src/skydive-direct-reflex.ts'
import { SkydiveLineParser } from '../src/skydive-line-parser.ts'
import type { CaptureGeometry, CoDriveEvent, ObservationBackend, ScreenInspectionRequest, UiElementNode } from '../src/types.ts'

const SAMPLE_GEOMETRY: CaptureGeometry = {
  pid: 4200,
  hwnd: 888,
  captureLeft: 100,
  captureTop: 50,
  cropWidth: 1000,
  cropHeight: 500,
  outputWidth: 1000,
  outputHeight: 500,
  capturedAt: new Date().toISOString(),
}

describe('Skydive Ultra Engine (anchors, focus-chaining, rclick/drag, annotations, scroll reflex)', () => {
  it('projects UIA interactive controls + OCR lines into [0..1000] anchors and strictly scrubs passwords', () => {
    const uiElements: UiElementNode[] = [
      { id: 'e1', role: 'Text', name: 'Static heading', bounds: { x: 120, y: 60, w: 200, h: 20 } },
      { id: 'e2', role: 'Button', name: '设置', bounds: { x: 900, y: 80, w: 80, h: 40 } },
      { id: 'e3', role: 'Edit', name: '密码输入框', isPassword: true, bounds: { x: 300, y: 200, w: 200, h: 30 } },
      { id: 'e4', role: 'Edit', name: 'Password', bounds: { x: 300, y: 260, w: 200, h: 30 } },
    ]
    const anchors = extractSkydiveAnchors({
      geometry: SAMPLE_GEOMETRY,
      uiElements,
      ocrLines: [
        // Overlaps e2 -> deduplicated
        { id: 'o1', text: '设置', confidence: 0.99, bounds: { x: 800, y: 30, w: 80, h: 40 }, center: { x: 840, y: 50 }, engine: 'paddle_ocr_v5_onnx' },
        // Distinct OCR target -> retained
        { id: 'o2', text: '导出报表', confidence: 0.98, bounds: { x: 400, y: 300, w: 100, h: 30 }, center: { x: 450, y: 315 }, engine: 'paddle_ocr_v5_onnx' },
        // Password label -> scrubbed
        { id: 'o3', text: '口令字段', confidence: 0.97, bounds: { x: 200, y: 400, w: 80, h: 20 }, center: { x: 240, y: 410 }, engine: 'paddle_ocr_v5_onnx' },
        // Low-accuracy WinRT OCR line -> excluded from Skydive anchors
        { id: 'o4', text: '低精度识别', confidence: 0.99, bounds: { x: 600, y: 350, w: 100, h: 30 }, center: { x: 650, y: 365 }, engine: 'windows_media_ocr' },
      ],
    })
    // Interactive Button prioritized ahead of passive Text; password fields and windows_media_ocr strictly excluded.
    expect(anchors.map(a => `${a.id}:${a.name}@${String(a.cx)},${String(a.cy)}`)).toEqual([
      'e2:设置@840,100',
      'e1:Static heading@120,40',
      'ocr1:导出报表@450,630',
    ])
  })

  it('enables smart focus-chaining on localized clicks while halting on layout shifts or second clicks', () => {
    // Localized caret focus change (MAD 0.02 <= 0.08) -> click chains seamlessly into type_text and press_key.
    expect(canChainNextStreamStep({
      previousAction: 'click',
      nextAction: 'type_text',
      lastChangeDiff: { changed: true, madScore: 0.02, verificationSource: 'mad' },
    })).toBe(true)
    expect(canChainNextStreamStep({
      previousAction: 'type_text',
      nextAction: 'press_key',
      lastChangeDiff: { changed: true, madScore: 0.03, verificationSource: 'mad' },
    })).toBe(true)

    // Large layout shift (MAD 0.25 > 0.08) or another coordinate click MUST stop and refresh!
    expect(canChainNextStreamStep({
      previousAction: 'click',
      nextAction: 'type_text',
      lastChangeDiff: { changed: true, madScore: 0.25, verificationSource: 'mad' },
    })).toBe(false)
    expect(canChainNextStreamStep({
      previousAction: 'click',
      nextAction: 'click',
      lastChangeDiff: { changed: true, madScore: 0.01, verificationSource: 'mad' },
    })).toBe(false)
    expect(canChainNextStreamStep({
      previousAction: 'click',
      nextAction: 'type_text',
      lastChangeDiff: { changed: true, visualDiffMad: 0.02, verificationSource: 'roi' },
    })).toBe(true)
    expect(canChainNextStreamStep({
      previousAction: 'click',
      nextAction: 'type_text',
      lastChangeDiff: { changed: true, visualDiffMad: 0.25, verificationSource: 'roi' },
    })).toBe(false)
    expect(canChainNextStreamStep({
      previousAction: 'click',
      nextAction: 'type_text',
      lastChangeDiff: { changed: false, madScore: 0, verificationSource: 'mad' },
    })).toBe(false)
  })

  it('parses rclick and drag commands in Freefall line stream grammar and synthesizes skill candidates', () => {
    const parser = new SkydiveLineParser(1000, 500)
    const cmds = [
      ...parser.feed('rclick 500 200\ndrag 100 100 600 400\ndone\n'),
      ...parser.finish(),
    ]
    expect(cmds).toEqual([
      { kind: 'action', input: { action: 'click', button: 'right', x: 500, y: 100, coordinate_space: 'image' } },
      { kind: 'action', input: { action: 'drag', x: 100, y: 50, to_x: 600, to_y: 200, coordinate_space: 'image' } },
      { kind: 'done' },
    ])

    expect(buildSkydiveSkillCandidate({
      instruction: '点击搜索框输入天气回车',
      target: 'Chrome',
      completed: [{ action: 'click' }, { action: 'type_text' }, { action: 'press_key' }],
    })).toEqual({
      suggestedName: '点击搜索框输入天气回车',
      target: 'Chrome',
      stepCount: 3,
      actions: ['click', 'type_text', 'press_key'],
    })
    expect(buildSkydiveSkillCandidate({
      instruction: '单步点击',
      target: 'Chrome',
      completed: [{ action: 'click' }],
    })).toBeUndefined()
  })

  it('builds click-through visual coach annotations mapping image coordinates via CaptureGeometry', () => {
    const built = buildAnnotationCoDriveEvent({
      sessionId: 'sess-coach',
      geometry: SAMPLE_GEOMETRY,
      args: {
        x: 500,
        y: 250,
        from_x: 300,
        from_y: 100,
        coordinate_space: 'image',
        annotation_shape: 'arrow',
        annotation_accent: 'emerald',
        annotation_step: 2,
        annotation_note: '点击这里导出',
        duration_ms: 6000,
      },
    })
    expect(built.point).toEqual({ x: 600, y: 300 })
    expect(built.annotation).toEqual({
      shape: 'arrow',
      accent: 'emerald',
      stepNumber: 2,
      note: '点击这里导出',
      fromPoint: { x: 400, y: 150 },
      durationMs: 6000,
    })
    expect(built.event).toMatchObject({
      active: true,
      sessionId: 'sess-coach',
      phase: 'spotlight',
      mode: 'dry_run',
      label: '步骤 2 · 点击这里导出',
    })
    expect(sameCoDriveAnnotation(built.annotation, { ...built.annotation })).toBe(true)
    expect(sameCoDriveAnnotation(built.annotation, { ...built.annotation, stepNumber: 3 })).toBe(false)
  })

  it('dispatches PageDown/Escape and foreground wheel scroll reflexes locally while guarding Enter/Ctrl+Z', async () => {
    const sid = SessionId('reflex-ultra')
    const execute = Object.assign(
      vi.fn(async (action: { kind: string }) => ({ performed: action.kind, fastKeyboard: action.kind === 'press_key' })),
      { verifiedPointer: true as const },
    )
    const backend: ObservationBackend & { performExtendedAction: typeof execute } = {
      listWindows: async () => [],
      inspectScreen: async () => ({ target: 'Browser', windows: [] }),
      performAction: async () => ({ performed: 'noop' }),
      performExtendedAction: execute,
    }
    const controlAbort = new AbortController()
    const driver = new SkydiveContinuousDriver({
      ctx: { get: () => undefined } as never,
      consent: {
        activeTargets: () => ['Browser'],
        getControlSignal: () => controlAbort.signal,
        hasSessionGrant: () => true,
        isSkydiveAutoSuppressed: () => false,
        revokeControlSession: vi.fn(),
      },
      resolveBackend: () => backend,
      isPanicSilent: () => false,
      redirectControl: () => false,
      snapLiveVision: vi.fn(),
      redirector: {
        isInFlight: () => false,
        begin: () => ({ signal: controlAbort.signal, getReason: () => undefined, done: vi.fn() }),
      },
      platform: 'win32',
    })

    expect(await driver.dispatchReflexKey(sid, { kind: 'key', key: 'PageDown' })).toEqual({ handled: true, fastKeyboard: true })
    expect(await driver.dispatchReflexKey(sid, { kind: 'key', key: 'Escape' })).toEqual({ handled: true, fastKeyboard: true })
    expect(await driver.dispatchReflexKey(sid, { kind: 'scroll', deltaY: -4 })).toEqual({ handled: true, fastKeyboard: false })
    expect(execute).toHaveBeenLastCalledWith(
      { kind: 'scroll', deltaY: -4, target: 'Browser' },
      { deliveryMode: 'foreground', skydivePointer: true },
      expect.any(AbortSignal),
    )

    // Activation & mutating actions remain strictly gated behind model control review.
    expect(await driver.dispatchReflexKey(sid, { kind: 'key', key: 'Enter' })).toEqual({ handled: false, reason: 'requires_control_review' })
    expect(await driver.dispatchReflexKey(sid, { kind: 'hotkey', keys: ['Ctrl', 'Z'] })).toEqual({ handled: false, reason: 'requires_control_review' })
  })

  it('executes Tier-1 <50ms named UIA/OCR click with instant mouse while rejecting ambiguous, password, and R2 controls', async () => {
    const sid = SessionId('direct-tier1')
    const store = new ObservationCaptureStore()
    const targetKey = normalizeObservationTarget('Browser').key
    const freshGeometry: CaptureGeometry = { ...SAMPLE_GEOMETRY, capturedAt: new Date().toISOString() }
    store.setTargetGeometry(sid, targetKey, freshGeometry)
    store.setSessionUiTree(sid, targetKey, 'Browser', {
      windowTitle: 'Browser',
      processName: 'msedge',
      pid: 4200,
      windowId: '888',
      coordinateSpace: 'screen',
      truncated: false,
      visitedCount: 5,
      elapsedMs: 2,
      elements: [
        { id: 'b1', role: 'Button', name: '设置', bounds: { x: 900, y: 80, w: 80, h: 40 } },
        { id: 'b2', role: 'Button', name: '详情', bounds: { x: 200, y: 120, w: 60, h: 30 } },
        { id: 'b3', role: 'Button', name: '详情', bounds: { x: 500, y: 120, w: 60, h: 30 } },
        { id: 'b4', role: 'Edit', name: '口令字段', isPassword: true, bounds: { x: 300, y: 200, w: 180, h: 30 } },
        { id: 'b5', role: 'Button', name: '删除文件', bounds: { x: 400, y: 300, w: 90, h: 36 } },
      ],
    })
    store.setLastScreenshot(sid, {
      png: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      targetKey,
      geometry: freshGeometry,
      localOcr: {
        provider: {
          id: 'windows_media_ocr',
          recognizePng: async () => ({
            ok: true,
            engine: 'windows_media_ocr',
            fullText: '切换标签页',
            lines: [],
            elapsedMs: 1,
          }),
        },
        fullText: '切换标签页',
        lines: [
          { id: 'o1', text: '切换标签页', confidence: 0.99, bounds: { x: 150, y: 200, w: 100, h: 30 }, center: { x: 200, y: 215 }, engine: 'windows_media_ocr' },
        ],
      },
      expiresAt: Date.now() + 60_000,
    })

    const execute = Object.assign(
      vi.fn(async (action: { kind: string }) => ({ performed: action.kind })),
      { verifiedPointer: true as const },
    )
    const backend: ObservationBackend & { performExtendedAction: typeof execute } = {
      listWindows: async () => [],
      inspectScreen: async () => ({ target: 'Browser', windows: [] }),
      performAction: async () => ({ performed: 'noop' }),
      performExtendedAction: execute,
    }
    const controlAbort = new AbortController()
    const deps = {
      consent: {
        activeTargets: () => ['Browser'],
        getControlSignal: () => controlAbort.signal,
        hasSessionGrant: () => true,
        isSkydiveAutoSuppressed: () => false,
      },
      captureStore: store,
      resolveBackend: () => backend,
      redirector: {
        isInFlight: () => false,
        begin: () => ({ signal: controlAbort.signal, getReason: () => undefined, done: vi.fn() }),
      },
      isHeld: () => false,
      isUnavailable: () => false,
      snapLiveVision: vi.fn(),
      platform: 'win32' as const,
    }

    // 1. Unique UIA button ("设置按钮" strips suffix -> "设置") executes instantaneously.
    const t0 = performance.now()
    const uiaHit = await dispatchDirectNamedTargetClick(deps, sid, { kind: 'click_target', targetLabel: '设置按钮' })
    const elapsedMs = performance.now() - t0
    expect(elapsedMs).toBeLessThan(50)
    expect(uiaHit).toEqual({
      handled: true, delegate: false, inputDelivered: true, performed: 'click', snappedTo: '设置', point: { x: 940, y: 100 },
    })
    expect(execute).toHaveBeenLastCalledWith(
      { kind: 'click', target: 'Browser', x: 940, y: 100, button: 'left', coordinateSpace: 'screen' },
      { deliveryMode: 'foreground', mouseSpeed: 'instant', skydivePointer: true },
      expect.any(AbortSignal),
    )
    // Verified input invalidates stale screenshot OCR immediately.
    expect(store.getLastScreenshot(sid)?.localOcr).toBeUndefined()

    // 2. Fresh WinRT OCR target resolves through captureGeometry into physical coordinates.
    store.setLastScreenshot(sid, {
      png: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x01]),
      targetKey,
      geometry: freshGeometry,
      localOcr: {
        provider: {
          id: 'windows_media_ocr',
          recognizePng: async () => ({
            ok: true,
            engine: 'windows_media_ocr',
            fullText: '切换标签页',
            lines: [],
            elapsedMs: 1,
          }),
        },
        fullText: '切换标签页',
        lines: [
          { id: 'o1', text: '切换标签页', confidence: 0.99, bounds: { x: 150, y: 200, w: 100, h: 30 }, center: { x: 200, y: 215 }, engine: 'windows_media_ocr' },
        ],
      },
      expiresAt: Date.now() + 60_000,
    })
    const ocrHit = await dispatchDirectNamedTargetClick(deps, sid, { kind: 'click_target', targetLabel: '切换标签页', doubleClick: true })
    expect(ocrHit).toEqual({
      handled: true, delegate: false, inputDelivered: true, performed: 'double_click', snappedTo: '切换标签页', point: { x: 300, y: 265 },
    })

    // 3. Ambiguous duplicate labels, password inputs, and R2 destructive controls NEVER dispatch OS input.
    const callCountBeforeGuards = execute.mock.calls.length
    expect(await dispatchDirectNamedTargetClick(deps, sid, { kind: 'click_target', targetLabel: '详情' }))
      .toEqual({ handled: false, delegate: true, reason: 'no_unique_match' })
    expect(await dispatchDirectNamedTargetClick(deps, sid, { kind: 'click_target', targetLabel: '口令字段' }))
      .toEqual({ handled: false, delegate: true, reason: 'password_blocked' })
    expect(await dispatchDirectNamedTargetClick(deps, sid, { kind: 'click_target', targetLabel: '删除文件' }))
      .toEqual({ handled: false, delegate: true, reason: 'r2_requires_confirm' })
    expect(execute).toHaveBeenCalledTimes(callCountBeforeGuards)
  })

  it('executes Tier-2 Omni single-brain actions with 40px magnetic UIA snap, R2/password blocking, and instant annotations', async () => {
    const sid = SessionId('omni-tier2')
    const store = new ObservationCaptureStore()
    const targetKey = normalizeObservationTarget('Browser').key
    const freshGeometry: CaptureGeometry = { ...SAMPLE_GEOMETRY, capturedAt: new Date().toISOString() }
    store.setTargetGeometry(sid, targetKey, freshGeometry)
    store.setSessionUiTree(sid, targetKey, 'Browser', {
      windowTitle: 'Browser',
      processName: 'msedge',
      pid: 4200,
      windowId: '888',
      coordinateSpace: 'screen',
      truncated: false,
      visitedCount: 2,
      elapsedMs: 1,
      elements: [
        // Screen center: (940, 100) -> norm1000: (840, 100)
        { id: 'b1', role: 'Button', name: '设置', bounds: { x: 900, y: 80, w: 80, h: 40 } },
        // Screen center: (445, 318) -> norm1000: (345, 536)
        { id: 'b2', role: 'Button', name: '立即支付', bounds: { x: 400, y: 300, w: 90, h: 36 } },
      ],
    })

    const execute = Object.assign(
      vi.fn(async (action: { kind: string }) => ({ performed: action.kind })),
      { verifiedPointer: true as const },
    )
    const published: CoDriveEvent[] = []
    const backend: ObservationBackend & { performExtendedAction: typeof execute } = {
      listWindows: async () => [],
      inspectScreen: async () => ({ target: 'Browser', windows: [] }),
      performAction: async () => ({ performed: 'noop' }),
      performExtendedAction: execute,
    }
    const controlAbort = new AbortController()
    const deps = {
      consent: {
        activeTargets: () => ['Browser'],
        getControlSignal: () => controlAbort.signal,
        hasSessionGrant: () => true,
        isSkydiveAutoSuppressed: () => false,
      },
      captureStore: store,
      resolveBackend: () => backend,
      redirector: {
        isInFlight: () => false,
        begin: () => ({ signal: controlAbort.signal, getReason: () => undefined, done: vi.fn() }),
      },
      isHeld: () => false,
      isUnavailable: () => false,
      snapLiveVision: vi.fn(),
      publishCoDrive: (ev: CoDriveEvent) => { published.push(ev) },
      platform: 'win32' as const,
    }

    // 1. Click aimed 20px off (860, 100 -> physical 960, 100) snaps magnetically to exact center of "设置" (940, 100).
    const snapped = await dispatchOmniFastAction(deps, sid, { action: 'click', x: 860, y: 100, targetName: '设置' })
    expect(snapped).toEqual({
      handled: true, delegate: false, inputDelivered: true, performed: 'click', snappedTo: '设置', point: { x: 940, y: 100 },
    })

    // 2. Click landing near R2 payment button ("立即支付") is strictly blocked with zero OS input.
    const r2Blocked = await dispatchOmniFastAction(deps, sid, { action: 'click', x: 345, y: 536 })
    expect(r2Blocked).toEqual({ handled: false, delegate: true, reason: 'r2_requires_confirm' })
    expect(execute).toHaveBeenCalledTimes(1)

    // 3. Click-through visual coach annotation fires with zero OS input.
    const annotated = await dispatchOmniFastAction(deps, sid, {
      action: 'annotate',
      x: 500,
      y: 200,
      annotationShape: 'circle',
      annotationNote: '点这里导出',
      annotationStep: 1,
    })
    expect(annotated).toEqual({
      handled: true, delegate: false, observeOnly: true, inputDelivered: false, performed: 'annotate', point: { x: 600, y: 150 },
    })
    expect(published).toHaveLength(1)
    expect(published[0]?.annotation?.note).toBe('点这里导出')
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('reuses fresh (<650ms) verified standard screenshots for Tier-3 stream startup and rejects stale or cruise shots', () => {
    const sid = SessionId('fresh-shot')
    const store = new ObservationCaptureStore()
    const targetKey = normalizeObservationTarget('Browser').key
    const freshGeometry: CaptureGeometry = { ...SAMPLE_GEOMETRY, capturedAt: new Date().toISOString() }
    const ref = { attachmentId: 'att-fresh', width: 1000, height: 500, mediaType: 'image/png' as const } as never
    store.setTargetGeometry(sid, targetKey, freshGeometry)
    store.setLastScreenshot(sid, {
      png: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      targetKey,
      geometry: freshGeometry,
      fused: { owner: {}, mode: 'standard', ref },
      expiresAt: Date.now() + 60_000,
    })

    const hit = getFreshStandardFrame(store, sid, 'Browser', 650)
    expect(hit?.image).toBe(ref)
    expect(hit?.geometry).toEqual(freshGeometry)

    // Mismatched target or cruise JPEG must NOT be reused for standard diffing.
    expect(getFreshStandardFrame(store, sid, 'Notepad', 650)).toBeUndefined()
    store.setLastScreenshot(sid, {
      png: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      targetKey,
      geometry: freshGeometry,
      fused: { owner: {}, mode: 'cruise', ref },
      expiresAt: Date.now() + 60_000,
    })
    expect(getFreshStandardFrame(store, sid, 'Browser', 650)).toBeUndefined()

    // Stale (>650ms) standard frame must NOT be reused.
    const staleGeometry: CaptureGeometry = { ...SAMPLE_GEOMETRY, capturedAt: new Date(Date.now() - 2_000).toISOString() }
    store.setTargetGeometry(sid, targetKey, staleGeometry)
    store.setLastScreenshot(sid, {
      png: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      targetKey,
      geometry: staleGeometry,
      fused: { owner: {}, mode: 'standard', ref },
      expiresAt: Date.now() + 60_000,
    })
    expect(getFreshStandardFrame(store, sid, 'Browser', 650)).toBeUndefined()
  })

  it('enforces full-bounds password/R2 guards, screen-vs-window containment, live cursor readback, and Turn-1 prewarm', async () => {
    const sid = SessionId('p0-security-prewarm')
    const store = new ObservationCaptureStore()
    const targetKey = normalizeObservationTarget('Browser').key
    const nowIso = new Date().toISOString()
    // Full display 2000x1000 vs consented target window [100..1100, 50..550]
    store.setTargetGeometry(sid, 'screen', {
      captureLeft: 0,
      captureTop: 0,
      cropWidth: 2000,
      cropHeight: 1000,
      outputWidth: 2000,
      outputHeight: 1000,
      capturedAt: nowIso,
    })
    const winGeo: CaptureGeometry = { ...SAMPLE_GEOMETRY, capturedAt: nowIso }
    store.setTargetGeometry(sid, targetKey, winGeo)

    const published: CoDriveEvent[] = []
    const execute = Object.assign(
      vi.fn(async (action: { kind: string; x?: number; y?: number }) => ({
        performed: action.kind,
        fastMouse: true,
        deliveryMode: 'foreground',
        observedCursorX: action.x ?? 0,
        observedCursorY: action.y ?? 0,
      })),
      { verifiedPointer: true as const },
    )
    const warmWorker = vi.fn()
    const inspectScreen = vi.fn(async (req: ScreenInspectionRequest) => ({
      target: req.target ?? 'Browser',
      windows: [],
      ...(req.includeUiTree === true
        ? {
          captureGeometry: winGeo,
          uiTree: {
            windowTitle: 'Browser',
            processName: 'msedge',
            pid: 4200,
            windowId: '888',
            coordinateSpace: 'screen' as const,
            truncated: false,
            visitedCount: 3,
            elapsedMs: 4,
            elements: [
              // Wide 360px password field: center at (380, 220), left edge at (200, 220) (>150px from center!)
              { id: 'pw1', role: 'Edit', name: '账户输入框', isPassword: true as const, bounds: { x: 200, y: 200, w: 360, h: 40 } },
              // Safe button near (940, 100)
              { id: 'ok1', role: 'Button', name: '刷新', bounds: { x: 900, y: 80, w: 80, h: 40 } },
            ],
          },
        }
        : {}),
    }))
    const backend: ObservationBackend & { performExtendedAction: typeof execute; warmWorker: typeof warmWorker } = {
      listWindows: async () => [],
      inspectScreen,
      performAction: async () => ({ performed: 'noop' }),
      performExtendedAction: execute,
      warmWorker,
    }
    const controlAbort = new AbortController()
    const deps = {
      consent: {
        activeTargets: () => ['Browser'],
        getControlSignal: () => controlAbort.signal,
        hasSessionGrant: () => true,
        isSkydiveAutoSuppressed: () => false,
      },
      captureStore: store,
      resolveBackend: () => backend,
      redirector: {
        isInFlight: () => false,
        begin: () => ({ signal: controlAbort.signal, getReason: () => undefined, done: vi.fn() }),
      },
      isHeld: () => false,
      isUnavailable: () => false,
      snapLiveVision: vi.fn(),
      publishCoDrive: (ev: CoDriveEvent) => { published.push(ev) },
      platform: 'win32' as const,
    }

    // 1. Before any UIA/OCR exists, live Omni H.264 coordinates execute directly inside verified window
    // bounds (opportunistic magnetic snap activates automatically once UIA/OCR prewarm lands).
    expect(await dispatchOmniFastAction(deps, sid, { action: 'click', x: 470, y: 100 }))
      .toEqual({ handled: true, delegate: false, inputDelivered: true, performed: 'click', point: { x: 940, y: 100 } })

    // 2. Speech-onset prewarm warms worker + seeds Turn-1 UIA cache without screenshot overhead.
    prewarmDirectSkydivePerception({
      resolveBackend: () => backend,
      getCaptureStore: () => store,
      consent: deps.consent,
      snapLiveVision: deps.snapLiveVision,
      isUnavailable: deps.isUnavailable,
      signal: controlAbort.signal,
    }, sid)
    expect(warmWorker).toHaveBeenCalledTimes(1)
    expect(deps.snapLiveVision).toHaveBeenCalledWith(sid)
    expect(inspectScreen).toHaveBeenCalledWith(
      expect.objectContaining({ target: 'Browser', includeScreenshot: false, includeUiTree: true }),
      expect.any(AbortSignal),
    )
    await vi.waitFor(() => { expect(store.getUiTree(sid)?.elementsById.size).toBe(2) })

    // 3. Click landing on left edge of wide password box (x=210 -> norm screen x=105, y=220) is blocked by full-bounds check!
    expect(await dispatchOmniFastAction(deps, sid, { action: 'click', x: 105, y: 220 }))
      .toEqual({ handled: false, delegate: true, reason: 'password_blocked' })

    // 4. Click landing outside consented window bounds (norm screen 900, 900 -> 1800, 900) is strictly blocked!
    expect(await dispatchOmniFastAction(deps, sid, { action: 'click', x: 900, y: 900 }))
      .toEqual({ handled: false, delegate: true, reason: 'outside_target_window' })

    // 5. Invalid annotate fromX/fromY out of [0..1000] is rejected.
    expect(await dispatchOmniFastAction(deps, sid, { action: 'annotate', x: 200, y: 200, fromX: 1500, fromY: 100 }))
      .toEqual({ handled: false, delegate: true, reason: 'invalid_coordinates' })

    // 6. Valid screen-projected click inside consented window (norm 470, 100 -> 940, 100)
    // executes and publishes live pointerConfirmed!
    const okClick = await dispatchOmniFastAction(deps, sid, { action: 'click', x: 470, y: 100 })
    expect(okClick).toEqual({
      handled: true, delegate: false, inputDelivered: true, performed: 'click', snappedTo: '刷新', point: { x: 940, y: 100 },
    })
    expect(published.at(-1)).toMatchObject({
      active: true,
      sessionId: sid,
      phase: 'spotlight',
      mode: 'live',
      point: { x: 940, y: 100 },
      pointerConfirmed: true,
      ripple: true,
    })

    // 7. LiveVision window mirroring populates geometry & active window into CaptureStore immediately.
    const mirrorSid = SessionId('live-vision-mirror')
    mirrorInspectedWindowToCaptureStore(store, mirrorSid, {
      target: 'Browser',
      windows: [],
      captureGeometry: winGeo,
      activeWindow: { id: 4200, processName: 'msedge', title: 'Browser', windowId: '888', isForeground: true },
      screenshotPng: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]),
    })
    expect(store.getGeometry(mirrorSid, targetKey)).toEqual(winGeo)
    expect(store.getLastWindows(mirrorSid)).toHaveLength(1)
  })

  it('resolves foreground target across multi-target grants for Tier-1 click, Tier-2 Omni, reflex key, and UIA prewarm', async () => {
    const sid = SessionId('multi-target-reflex')
    const store = new ObservationCaptureStore()
    const nowIso = new Date().toISOString()
    const edgeWin = { id: 101, processName: 'msedge.exe', title: 'Settings - Edge', windowId: '1001', isForeground: true }
    const noteWin = { id: 202, processName: 'notepad.exe', title: 'Notes', windowId: '2002', isForeground: false }
    store.mergeLastWindows(sid, [edgeWin, noteWin], edgeWin)

    let granted = ['screen', 'msedge']
    const consent = {
      activeTargets: () => granted,
      hasSessionGrant: (_id: SessionId, _tier: 'observe' | 'control', target: string) => granted.includes(target),
      getControlSignal: () => new AbortController().signal,
      isSkydiveAutoSuppressed: () => false,
      revokeControlSession: vi.fn(),
    }

    // 1. Multiple grants including foreground window -> picks the specific matching foreground target ('msedge').
    expect(resolveActiveReflexTarget(consent, store, sid)).toEqual({ ok: true, target: 'msedge' })

    // 2. Switching foreground to another un-individually-granted app falls back to granted 'screen'.
    const otherWin = { id: 303, processName: 'explorer.exe', title: 'Desktop', windowId: '3003', isForeground: true }
    store.mergeLastWindows(sid, [{ ...edgeWin, isForeground: false }, otherWin], otherWin)
    expect(resolveActiveReflexTarget(consent, store, sid)).toEqual({ ok: true, target: 'screen' })

    // 3. Multiple specific window grants WITHOUT 'screen' fail closed when foreground is ungranted.
    granted = ['msedge', 'notepad']
    expect(resolveActiveReflexTarget(consent, store, sid)).toEqual({ ok: false, reason: 'requires_control_review' })

    // 4. Switching foreground to notepad selects 'notepad' cleanly across direct click, reflex key, and prewarm!
    const fgNote = { ...noteWin, isForeground: true }
    store.mergeLastWindows(sid, [{ ...edgeWin, isForeground: false }, fgNote], fgNote)
    expect(resolveActiveReflexTarget(consent, store, sid)).toEqual({ ok: true, target: 'notepad' })

    const noteKey = normalizeObservationTarget('notepad').key
    const noteGeo: CaptureGeometry = { ...SAMPLE_GEOMETRY, pid: 202, hwnd: 2002, capturedAt: nowIso }
    store.setTargetGeometry(sid, noteKey, noteGeo)
    store.setSessionUiTree(sid, noteKey, 'notepad', {
      windowTitle: 'Notes',
      processName: 'notepad.exe',
      pid: 202,
      windowId: '2002',
      coordinateSpace: 'screen',
      truncated: false,
      visitedCount: 1,
      elapsedMs: 1,
      elements: [{ id: 'b1', role: 'Button', name: '保存草稿', bounds: { x: 200, y: 120, w: 80, h: 30 }, enabled: true }],
    }, fgNote, { lastScreenshotGeometry: noteGeo })

    const execute = Object.assign(
      vi.fn(async (action: { kind: string; x?: number; y?: number }) => ({
        performed: action.kind,
        fastMouse: action.kind === 'click',
        fastKeyboard: action.kind === 'press_key',
        deliveryMode: 'foreground',
        observedCursorX: action.x ?? 0,
        observedCursorY: action.y ?? 0,
      })),
      { verifiedPointer: true as const },
    )
    const inspectScreen = vi.fn(async (req: ScreenInspectionRequest) => ({
      target: req.target ?? 'notepad',
      windows: [fgNote],
      activeWindow: fgNote,
      captureGeometry: noteGeo,
    }))
    const backend: ObservationBackend & { performExtendedAction: typeof execute } = {
      listWindows: async () => [fgNote],
      inspectScreen,
      performAction: async () => ({ performed: 'noop' }),
      performExtendedAction: execute,
    }
    const controlAbort = new AbortController()
    const clickRes = await dispatchDirectNamedTargetClick({
      consent,
      captureStore: store,
      resolveBackend: () => backend,
      redirector: { isInFlight: () => false, begin: () => ({ signal: controlAbort.signal, getReason: () => undefined, done: vi.fn() }) },
      isHeld: () => false,
      isUnavailable: () => false,
      snapLiveVision: vi.fn(),
      platform: 'win32',
    }, sid, { kind: 'click_target', targetLabel: '保存草稿' })
    expect(clickRes).toMatchObject({ handled: true, performed: 'click', snappedTo: '保存草稿' })

    const driver = new SkydiveContinuousDriver({
      ctx: {} as never,
      consent,
      getCaptureStore: () => store,
      resolveBackend: () => backend,
      isPanicSilent: () => false,
      isSkydiveControlEnabled: () => true,
      redirectControl: () => true,
      snapLiveVision: vi.fn(),
      redirector: { isInFlight: () => false, begin: () => ({ signal: controlAbort.signal, getReason: () => undefined, done: vi.fn() }) },
      platform: 'win32',
    })
    expect(await driver.dispatchReflexKey(sid, { kind: 'key', key: 'ArrowDown' })).toEqual({ handled: true, fastKeyboard: true })
    expect(execute).toHaveBeenLastCalledWith(
      { kind: 'press_key', key: 'ArrowDown', target: 'notepad' },
      { deliveryMode: 'foreground', skydivePointer: true },
      expect.any(AbortSignal),
    )

    // Prewarm also resolves foreground 'notepad' with includeUiTree: true even with 2 granted targets!
    const prewarmStore = new ObservationCaptureStore()
    prewarmStore.mergeLastWindows(sid, [{ ...edgeWin, isForeground: false }, fgNote], fgNote)
    prewarmDirectSkydivePerception({
      resolveBackend: () => backend,
      getCaptureStore: () => prewarmStore,
      consent,
      snapLiveVision: vi.fn(),
      isUnavailable: () => false,
      signal: controlAbort.signal,
    }, sid)
    expect(inspectScreen).toHaveBeenCalledWith(
      expect.objectContaining({ target: 'notepad', includeScreenshot: false, includeUiTree: true }),
      expect.any(AbortSignal),
    )

    // Tier-2 Omni fast action also executes press_key, hotkey, and type_text directly via runVerifiedForegroundAction.
    const omniDeps = {
      consent,
      captureStore: store,
      resolveBackend: () => backend,
      redirector: { isInFlight: () => false, begin: () => ({ signal: controlAbort.signal, getReason: () => undefined, done: vi.fn() }) },
      isHeld: () => false,
      isUnavailable: () => false,
      snapLiveVision: vi.fn(),
      platform: 'win32' as const,
    }
    expect(await dispatchOmniFastAction(omniDeps, sid, { action: 'press_key', key: 'Tab' }))
      .toMatchObject({ handled: true, performed: 'press_key' })
    expect(await dispatchOmniFastAction(omniDeps, sid, { action: 'hotkey', keys: ['Ctrl', 's'] }))
      .toMatchObject({ handled: true, performed: 'hotkey' })
    expect(await dispatchOmniFastAction(omniDeps, sid, { action: 'type_text', text: 'hello' }))
      .toMatchObject({ handled: true, performed: 'type_text' })
    expect(await dispatchOmniFastAction(omniDeps, sid, { action: 'type_text', text: '' }))
      .toMatchObject({ handled: false, delegate: true, reason: 'invalid_text' })
    expect(await dispatchOmniFastAction(omniDeps, sid, { action: 'type_text', text: '   ' }))
      .toMatchObject({ handled: false, delegate: true, reason: 'invalid_text' })
    expect(await dispatchOmniFastAction(omniDeps, sid, { action: 'type_text', text: 'hello\n' }))
      .toMatchObject({ handled: false, delegate: true, reason: 'invalid_text' })
    expect(await dispatchOmniFastAction(omniDeps, sid, { action: 'hotkey', keys: ['Ctrl', ' '] }))
      .toMatchObject({ handled: true, performed: 'hotkey' })
    expect(await dispatchOmniFastAction(omniDeps, sid, { action: 'press_key', key: 'NoSuchFakeKey99' }))
      .toMatchObject({ handled: false, delegate: true, reason: 'invalid_key' })
  })

  it('snapNormPointToUiTarget avoids passive/oversized containers, prefers innermost containment, enforces tight proximity, and keeps full security guards', () => {
    const geo: CaptureGeometry = {
      captureLeft: 0,
      captureTop: 0,
      cropWidth: 1000,
      cropHeight: 1000,
      outputWidth: 1000,
      outputHeight: 1000,
      capturedAt: new Date().toISOString(),
    }

    // 1. Passive containers (Window, Pane, Group, Document, List, Text, Custom) and oversized interactive Edit MUST NOT hijack clicks.
    const passiveNodes: UiElementNode[] = [
      { id: 'w1', role: 'Window', name: 'MainWindow', bounds: { x: 0, y: 0, w: 1000, h: 1000 } },
      { id: 'p1', role: 'Pane', name: 'ToolbarPane', bounds: { x: 200, y: 100, w: 200, h: 80 } },
      { id: 'g1', role: 'Group', name: 'SectionGroup', bounds: { x: 240, y: 110, w: 120, h: 60 } },
      { id: 't1', role: 'Text', name: '说明文字', bounds: { x: 290, y: 130, w: 40, h: 20 } },
      { id: 'c1', role: 'Custom', name: 'CustomCanvas', bounds: { x: 270, y: 120, w: 60, h: 40 } },
      { id: 'eBig', role: 'Edit', name: '代码编辑区', bounds: { x: 100, y: 300, w: 800, h: 500 } },
    ]
    // Point (295, 138) lies inside Window, Pane, Group, Custom, and Text -> stays exact rawPoint (295, 138).
    expect(snapNormPointToUiTarget({
      normX: 295, normY: 138, rawTarget: 'screen', geometry: geo, uiElements: passiveNodes,
    })).toEqual({ ok: true, point: { x: 295, y: 138 } })
    // Point (180, 360) inside oversized 800x500 Edit -> stays exact rawPoint (180, 360) instead of yanking to (500, 550).
    expect(snapNormPointToUiTarget({
      normX: 180, normY: 360, rawTarget: 'screen', geometry: geo, uiElements: passiveNodes,
    })).toEqual({ ok: true, point: { x: 180, y: 360 } })

    // 2. Innermost interactive containment wins over outer interactive parent regardless of node order.
    const nestedNodes: UiElementNode[] = [
      { id: 'tab1', role: 'TabItem', name: '首页标签', bounds: { x: 100, y: 40, w: 180, h: 36 } },
      { id: 'close1', role: 'Button', name: '关闭标签', bounds: { x: 252, y: 46, w: 20, h: 24 } },
    ]
    expect(snapNormPointToUiTarget({
      normX: 256, normY: 56, rawTarget: 'screen', geometry: geo, uiElements: nestedNodes,
    })).toEqual({ ok: true, point: { x: 262, y: 58 }, snappedTo: '关闭标签' })
    expect(snapNormPointToUiTarget({
      normX: 256, normY: 56, rawTarget: 'screen', geometry: geo, uiElements: [...nestedNodes].reverse(),
    })).toEqual({ ok: true, point: { x: 262, y: 58 }, snappedTo: '关闭标签' })

    // 3. Dense neighboring controls: tight <=10px unnamed edge proximity, <=24px named edge proximity, no 40px hijack,
    // and normal wide buttons (100x36) still snap on near-edge misses instead of failing center-distance checks.
    const denseButtons: UiElementNode[] = [
      { id: 'btnA', role: 'Button', name: '加粗', bounds: { x: 100, y: 100, w: 28, h: 28 } }, // center (114, 114)
      { id: 'btnB', role: 'Button', name: '斜体', bounds: { x: 140, y: 100, w: 28, h: 28 } }, // center (154, 114)
      { id: 'btnS', role: 'Button', name: 'S', bounds: { x: 180, y: 100, w: 28, h: 28 } }, // 1-char label
      { id: 'btnSave', role: 'ControlType.Button', name: '保存', bounds: { x: 300, y: 200, w: 100, h: 36 } }, // center (350, 218)
    ]
    // 14px left of btnA edge without targetName (> 10px) -> does NOT hijack!
    expect(snapNormPointToUiTarget({
      normX: 86, normY: 114, rawTarget: 'screen', geometry: geo, uiElements: denseButtons,
    })).toEqual({ ok: true, point: { x: 86, y: 114 } })
    // 6px left of btnA edge without targetName (<= 10px) -> snaps to btnA.
    expect(snapNormPointToUiTarget({
      normX: 94, normY: 114, rawTarget: 'screen', geometry: geo, uiElements: denseButtons,
    })).toEqual({ ok: true, point: { x: 114, y: 114 }, snappedTo: '加粗' })
    // 14px left of btnA edge WITH matching targetName (<= 24px) -> snaps to btnA.
    expect(snapNormPointToUiTarget({
      normX: 86, normY: 114, rawTarget: 'screen', targetName: '加粗按钮', geometry: geo, uiElements: denseButtons,
    })).toEqual({ ok: true, point: { x: 114, y: 114 }, snappedTo: '加粗' })
    // 28px left of btnA edge even WITH matching targetName (> 24px) -> does NOT snap.
    expect(snapNormPointToUiTarget({
      normX: 72, normY: 114, rawTarget: 'screen', targetName: '加粗', geometry: geo, uiElements: denseButtons,
    })).toEqual({ ok: true, point: { x: 72, y: 114 } })
    // Between btnA (2px from edge) and btnB (10px from edge), explicit targetName '斜体' picks named btnB over closer unnamed btnA.
    expect(snapNormPointToUiTarget({
      normX: 130, normY: 114, rawTarget: 'screen', targetName: '斜体', geometry: geo, uiElements: denseButtons,
    })).toEqual({ ok: true, point: { x: 154, y: 114 }, snappedTo: '斜体' })
    // Normal 100x36 ControlType.Button snaps on 4px top-edge / 5px left-edge misses (center is 22px / 55px away!).
    expect(snapNormPointToUiTarget({
      normX: 350, normY: 196, rawTarget: 'screen', geometry: geo, uiElements: denseButtons,
    })).toEqual({ ok: true, point: { x: 350, y: 218 }, snappedTo: '保存' })
    expect(snapNormPointToUiTarget({
      normX: 295, normY: 218, rawTarget: 'screen', geometry: geo, uiElements: denseButtons,
    })).toEqual({ ok: true, point: { x: 350, y: 218 }, snappedTo: '保存' })
    // 1-char toolbar button 'S' MUST NOT falsely match targetName 'save' (14px away > 10px unnamed radius).
    expect(snapNormPointToUiTarget({
      normX: 222, normY: 114, rawTarget: 'screen', targetName: 'save', geometry: geo, uiElements: denseButtons,
    })).toEqual({ ok: true, point: { x: 222, y: 114 } })

    // 3b. Named child button beats unmatched outer TabItem, sliders & wide rows/OCR lines never yank far off-target!
    // Aiming 2px left of close1 (inside tab1) WITH targetName='关闭标签' snaps to close1, NOT tab1!
    expect(snapNormPointToUiTarget({
      normX: 250, normY: 58, rawTarget: 'screen', targetName: '关闭标签', geometry: geo, uiElements: nestedNodes,
    })).toEqual({ ok: true, point: { x: 262, y: 58 }, snappedTo: '关闭标签' })
    // Slider click at right end (280, 312) stays at (280, 312) instead of snapping to 50% center (200, 312).
    expect(snapNormPointToUiTarget({
      normX: 280, normY: 312, rawTarget: 'screen', geometry: geo,
      uiElements: [{ id: 'vol1', role: 'Slider', name: '音量', bounds: { x: 100, y: 300, w: 200, h: 24 } }],
    })).toEqual({ ok: true, point: { x: 280, y: 312 } })
    // Wide 400x44 ListItem & wide 320x24 Paddle OCR menu line MUST NOT yank clicks >48px away to center.
    expect(snapNormPointToUiTarget({
      normX: 460, normY: 522, rawTarget: 'screen', geometry: geo,
      uiElements: [{ id: 'row1', role: 'ListItem', name: '聊天记录项', bounds: { x: 100, y: 500, w: 400, h: 44 } }],
    })).toEqual({ ok: true, point: { x: 460, y: 522 } })
    expect(snapNormPointToUiTarget({
      normX: 115, normY: 612, rawTarget: 'screen', geometry: geo,
      ocrLines: [{ id: 'menu-ocr', text: '文件 编辑 选择 查看 转到', confidence: 0.99, bounds: { x: 100, y: 600, w: 320, h: 24 }, center: { x: 260, y: 612 }, engine: 'paddle_ocr_v5_onnx' }],
    })).toEqual({ ok: true, point: { x: 115, y: 612 } })

    // 4. OCR snapping skips windows_media_ocr while snapping paddle_ocr_v5_onnx;
    // password & R2 security guards remain active on ALL nodes/OCR (by edge distance + post-snap safety).
    expect(snapNormPointToUiTarget({
      normX: 410,
      normY: 410,
      rawTarget: 'screen',
      geometry: geo,
      ocrLines: [
        { id: 'winrt-1', text: '导出报表', confidence: 0.99, bounds: { x: 400, y: 400, w: 80, h: 24 }, center: { x: 440, y: 412 }, engine: 'windows_media_ocr' },
      ],
    })).toEqual({ ok: true, point: { x: 410, y: 410 } })
    expect(snapNormPointToUiTarget({
      normX: 410,
      normY: 410,
      rawTarget: 'screen',
      geometry: geo,
      ocrLines: [
        { id: 'paddle-1', text: '导出报表', confidence: 0.99, bounds: { x: 400, y: 400, w: 80, h: 24 }, center: { x: 440, y: 412 }, engine: 'paddle_ocr_v5_onnx' },
      ],
    })).toEqual({ ok: true, point: { x: 440, y: 412 }, snappedTo: '导出报表' })
    // Passive Text/Pane & windows_media_ocr password and R2 security guards MUST still block up to 40px from edge!
    expect(snapNormPointToUiTarget({
      normX: 500,
      normY: 500,
      rawTarget: 'screen',
      geometry: geo,
      uiElements: [{ id: 'pwText', role: 'Text', name: '输入密码', bounds: { x: 515, y: 490, w: 40, h: 20 } }],
    })).toEqual({ ok: false, reason: 'password_blocked' })
    expect(snapNormPointToUiTarget({
      normX: 500,
      normY: 500,
      rawTarget: 'screen',
      geometry: geo,
      ocrLines: [{ id: 'winrt-r2', text: '立即支付', confidence: 0.99, bounds: { x: 510, y: 490, w: 50, h: 20 }, center: { x: 535, y: 500 }, engine: 'windows_media_ocr' }],
    })).toEqual({ ok: false, reason: 'r2_requires_confirm' })
    // Edge-distance security guard: 5px outside left edge of 360px-wide password field / 200px-wide R2 button MUST block!
    expect(snapNormPointToUiTarget({
      normX: 195,
      normY: 720,
      rawTarget: 'screen',
      geometry: geo,
      uiElements: [{ id: 'pwWide', role: 'Edit', name: '输入', isPassword: true, bounds: { x: 200, y: 700, w: 360, h: 40 } }],
    })).toEqual({ ok: false, reason: 'password_blocked' })
    expect(snapNormPointToUiTarget({
      normX: 195,
      normY: 720,
      rawTarget: 'screen',
      geometry: geo,
      uiElements: [{ id: 'r2Wide', role: 'Button', name: '永久删除全部数据', bounds: { x: 200, y: 700, w: 200, h: 36 } }],
    })).toEqual({ ok: false, reason: 'r2_requires_confirm' })
    // Post-snap safety guard: snapping onto a wide button whose center lands inside an overlapping password field MUST block!
    expect(snapNormPointToUiTarget({
      normX: 210,
      normY: 820,
      rawTarget: 'screen',
      targetName: '登录表单按钮',
      geometry: geo,
      uiElements: [
        { id: 'wideBtn', role: 'Button', name: '登录表单按钮', bounds: { x: 200, y: 800, w: 360, h: 40 } }, // center (380, 820)
        { id: 'overlapPw', role: 'Edit', name: 'pin', isPassword: true, bounds: { x: 350, y: 805, w: 60, h: 30 } }, // 140px from rawPoint, covers center!
      ],
    })).toEqual({ ok: false, reason: 'password_blocked' })
    // D1 post-snap guard radius (UIA & OCR): snapping from >40px outside a password/R2 control into <=40px MUST block!
    expect(snapNormPointToUiTarget({
      normX: 210,
      normY: 820,
      rawTarget: 'screen',
      targetName: '登录表单按钮',
      geometry: geo,
      uiElements: [
        { id: 'wideBtn', role: 'Button', name: '登录表单按钮', bounds: { x: 200, y: 800, w: 200, h: 40 } }, // center (300, 820)
        { id: 'nearPw', role: 'Edit', name: '密码', isPassword: true, bounds: { x: 306, y: 804, w: 120, h: 32 } }, // 96px from rawPoint, 6px from center!
      ],
    })).toEqual({ ok: false, reason: 'password_blocked' })
    expect(snapNormPointToUiTarget({
      normX: 210,
      normY: 820,
      rawTarget: 'screen',
      targetName: '查看详情',
      geometry: geo,
      uiElements: [
        { id: 'wideBtn', role: 'Button', name: '查看详情', bounds: { x: 200, y: 800, w: 200, h: 40 } }, // center (300, 820)
        { id: 'nearR2', role: 'Button', name: '确认支付', bounds: { x: 314, y: 804, w: 120, h: 32 } }, // 104px from rawPoint, 14px from center!
      ],
    })).toEqual({ ok: false, reason: 'r2_requires_confirm' })
    expect(snapNormPointToUiTarget({
      normX: 210,
      normY: 820,
      rawTarget: 'screen',
      targetName: '查看详情',
      geometry: geo,
      ocrLines: [
        { id: 'ocrBtn', text: '查看详情', confidence: 0.99, bounds: { x: 200, y: 800, w: 200, h: 40 }, center: { x: 300, y: 820 }, engine: 'paddle_ocr_v5_onnx' },
        { id: 'ocrR2', text: '确认支付', confidence: 0.99, bounds: { x: 314, y: 804, w: 120, h: 32 }, center: { x: 374, y: 820 }, engine: 'paddle_ocr_v5_onnx' },
      ],
    })).toEqual({ ok: false, reason: 'r2_requires_confirm' })
    // Wide single-line snap exceeding postSnapGuardScanRadiusPx (280px) MUST still catch post-snap password controls.
    expect(snapNormPointToUiTarget({
      normX: 110,
      normY: 820,
      rawTarget: 'screen',
      targetName: '备注输入',
      geometry: geo,
      uiElements: [
        { id: 'hugeEdit', role: 'Edit', name: '备注输入', bounds: { x: 100, y: 800, w: 720, h: 40 } }, // center (460, 820), shift=350px
        { id: 'farPw', role: 'Edit', name: '密码', isPassword: true, bounds: { x: 470, y: 804, w: 100, h: 32 } }, // 360px from rawPoint, 10px from center!
      ],
    })).toEqual({ ok: false, reason: 'password_blocked' })
  })
})
