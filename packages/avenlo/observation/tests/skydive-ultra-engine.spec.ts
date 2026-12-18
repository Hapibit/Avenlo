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
import {
  dispatchDirectNamedTargetClick,
  dispatchOmniFastAction,
  mirrorInspectedWindowToCaptureStore,
  peekFreshSkydiveSnapshot,
  prewarmDirectSkydivePerception,
  resolveActiveReflexTarget,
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
        { id: 'o1', text: '设置', confidence: 0.99, bounds: { x: 800, y: 30, w: 80, h: 40 }, center: { x: 840, y: 50 }, engine: 'windows_media_ocr' },
        // Distinct OCR target -> retained
        { id: 'o2', text: '导出报表', confidence: 0.98, bounds: { x: 400, y: 300, w: 100, h: 30 }, center: { x: 450, y: 315 }, engine: 'windows_media_ocr' },
        // Password label -> scrubbed
        { id: 'o3', text: '口令字段', confidence: 0.97, bounds: { x: 200, y: 400, w: 80, h: 20 }, center: { x: 240, y: 410 }, engine: 'windows_media_ocr' },
      ],
    })
    // Interactive Button prioritized ahead of passive Text; password fields strictly excluded.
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
    expect(uiaHit).toEqual({ handled: true, delegate: false, performed: 'click', snappedTo: '设置', point: { x: 940, y: 100 } })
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
    expect(ocrHit).toEqual({ handled: true, delegate: false, performed: 'double_click', snappedTo: '切换标签页', point: { x: 300, y: 265 } })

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
    expect(snapped).toEqual({ handled: true, delegate: false, performed: 'click', snappedTo: '设置', point: { x: 940, y: 100 } })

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
    expect(annotated).toEqual({ handled: true, delegate: false, performed: 'annotate', point: { x: 600, y: 150 } })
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

    const hit = peekFreshSkydiveSnapshot(store, sid, 'Browser', 650)
    expect(hit?.image).toBe(ref)
    expect(hit?.geometry).toEqual(freshGeometry)

    // Mismatched target or cruise JPEG must NOT be reused for standard diffing.
    expect(peekFreshSkydiveSnapshot(store, sid, 'Notepad', 650)).toBeUndefined()
    store.setLastScreenshot(sid, {
      png: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      targetKey,
      geometry: freshGeometry,
      fused: { owner: {}, mode: 'cruise', ref },
      expiresAt: Date.now() + 60_000,
    })
    expect(peekFreshSkydiveSnapshot(store, sid, 'Browser', 650)).toBeUndefined()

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
    expect(peekFreshSkydiveSnapshot(store, sid, 'Browser', 650)).toBeUndefined()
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

    // 1. Before any UIA/OCR exists, blind coordinate clicks MUST delegate (`no_perception_guard`).
    expect(await dispatchOmniFastAction(deps, sid, { action: 'click', x: 470, y: 100 }))
      .toEqual({ handled: false, delegate: true, reason: 'no_perception_guard' })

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
    expect(okClick).toEqual({ handled: true, delegate: false, performed: 'click', snappedTo: '刷新', point: { x: 940, y: 100 } })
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
  })
})
