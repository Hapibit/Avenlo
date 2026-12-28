import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { createLocalObservationBackend, MAX_CUA_ELEMENTS } from '../src/backend.ts'
import { createBrowserLaneProvider } from '../src/browser-lane.ts'
import { ObservationConsentManager } from '../src/consent.ts'
import { CONTROL_ALLOW_ONCE_LABEL } from '../src/types.ts'
import { samePhysicalCaptureBounds } from '../src/capture-geometry-utils.ts'
import { resolveViewportProjectionBounds, viewportToProjectionBounds } from '../src/skydive-viewport.ts'
import type { CaptureGeometry, WebRtcStreamViewport } from '../src/types.ts'

describe('Skydive 1K/2K/4K cross-resolution, asymmetric dual-monitor, speculative pre-hover & browser UIA optimization', () => {
  it('Browser / Electron deep UIA budget & synchronous zero-modal CDP profile confirmation check', async () => {
    // 1. BrowserLaneProvider.isProfileConfirmed is 0ms, pure, and pops ZERO R2 modals when unattached
    const onR2Confirm = vi.fn(async () => true)
    const browserCtx = new Context()
    const sid = SessionId('s-browser-check')
    const agent = { id: 'browser-check-agent', ctx: browserCtx, session: { id: sid, header: { agentPreset: 'chat' } } } as never
    browserCtx.provide('agents', { roots: () => [agent], get: (id: string) => (id === 'browser-check-agent' ? agent : undefined) } as never)
    browserCtx.provide('userQuestions' as never, {
      ask: async () => ({
        answers: [{ id: 'avenlo-control-r2-consent', selected: [CONTROL_ALLOW_ONCE_LABEL] }],
      }),
    } as never)
    const consent = new ObservationConsentManager(browserCtx)
    try {
      const lane = createBrowserLaneProvider({
        ctx: browserCtx,
        consent,
        onR2Confirm,
        resolveBackend: () => ({
          browserTool: async () => ({ text: '{"ok":true}', rawJson: '{"ok":true}', isError: false, parsed: { ok: true } }),
        }),
      })
      expect(lane.isProfileConfirmed(sid)).toBe(false)
      expect(onR2Confirm).not.toHaveBeenCalled()

      await lane.execute({ toolName: 'browser_prepare', args: { attachExisting: true }, sessionId: sid }, new AbortController().signal)
      expect(onR2Confirm).not.toHaveBeenCalled()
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

  it('Asymmetric dual-monitor & negative-left projection preserves monitor bounds and detects static physical bounds', () => {
    const leftViewport: WebRtcStreamViewport = {
      displayId: '2',
      physicalBounds: { x: -1920, y: 0, width: 1920, height: 1080 },
      logicalBounds: { x: -1920, y: 0, width: 1920, height: 1080 },
      dpiScale: 1,
      captureEpoch: 1,
    }
    expect(viewportToProjectionBounds(leftViewport)).toEqual({ left: -1920, top: 0, width: 1920, height: 1080 })
    expect(resolveViewportProjectionBounds(undefined, undefined, 'screen:2', leftViewport)).toEqual({
      left: -1920, top: 0, width: 1920, height: 1080,
    })
    const geo896: CaptureGeometry = {
      captureLeft: 100, captureTop: 50, cropWidth: 1600, cropHeight: 900,
      outputWidth: 896, outputHeight: 504, capturedAt: new Date().toISOString(),
    }
    const geo1568: CaptureGeometry = { ...geo896, outputWidth: 1568, outputHeight: 882 }
    const geoMoved: CaptureGeometry = { ...geo1568, captureLeft: 400 }
    expect(samePhysicalCaptureBounds(geo896, geo1568)).toBe(true)
    expect(samePhysicalCaptureBounds(geo896, geoMoved)).toBe(false)
  })
})
