import { Context } from '@deepseek-ai/cordis'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import { ObservationCaptureStore } from '../src/capture-store.ts'
import {
  DEFAULT_FUSED_SETTLE_MS,
  HEAVY_IDE_FUSED_SETTLE_MS,
  HEAVY_WEB_FUSED_SETTLE_MS,
  resolveAdaptiveFusedSettleMs,
} from '../src/skydive-fast-act.ts'
import { SkydiveInputVerificationService } from '../src/skydive-input-verify.ts'
import { ObservationGuardStore } from '../src/tools-verify.ts'
import { isUncertainPasswordFocusClass } from '../src/win32-native-probes.ts'
import type { ObservationBackend } from '../src/types.ts'

describe('Skydive weak-model compensation (IDE settle)', () => {
  it('W-2 & W-3: flags JetBrains Swing/Qt/Flutter/WinUI focus classes as password-uncertain and early-exits heavy IDE settle as soon as ROI changes', async () => {
    for (const cls of ['SunAwtFrame', 'SunAwtDialog', 'Qt6QWindowIcon', 'FLUTTER_RUNNER_WIN32_WINDOW', 'WinUIDesktopWin32WindowClass', 'AvaloniaWindow']) {
      expect(isUncertainPasswordFocusClass(cls)).toBe(true)
    }
    expect(isUncertainPasswordFocusClass('Edit')).toBe(false)
    expect(resolveAdaptiveFusedSettleMs({ actionKind: 'click', activeProcessName: 'idea64.exe' })).toBe(HEAVY_IDE_FUSED_SETTLE_MS)
    expect(resolveAdaptiveFusedSettleMs({ actionKind: 'click', activeWindowLabel: '[chrome] Docs' })).toBe(HEAVY_WEB_FUSED_SETTLE_MS)
    expect(resolveAdaptiveFusedSettleMs({ actionKind: 'type_text', activeProcessName: 'idea64' })).toBe(DEFAULT_FUSED_SETTLE_MS)
    expect(resolveAdaptiveFusedSettleMs({ actionKind: 'click', activeProcessName: 'notepad' })).toBe(DEFAULT_FUSED_SETTLE_MS)
    expect(resolveAdaptiveFusedSettleMs({ actionKind: 'click', activeProcessName: 'idea64', explicitSettleMs: 40 })).toBe(40)

    const ctx = new Context()
    const captureStore = new ObservationCaptureStore()
    const guardStore = new ObservationGuardStore()
    const sid = SessionId('s-idea-settle')
    captureStore.setLastWindows(sid, [{ id: 777, windowId: '9001', processName: 'idea64', title: 'Avenlo - IntelliJ IDEA', isForeground: true }])
    ctx.provide('attachments', {
      saveImage: async (img: { data: Uint8Array; mediaType: 'image/png' | 'image/jpeg' }) => ({
        attachmentId: AttachmentId('att-idea'), mediaType: img.mediaType, bytes: img.data.byteLength, width: 100, height: 100,
      }),
    } as never)
    const beforeLuma = new Uint8Array(128 * 128).fill(20)
    const afterLuma = new Uint8Array(128 * 128).fill(220)
    let probeCount = 0
    const png1x1 = Uint8Array.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x64, 0x00, 0x00, 0x00, 0x64, 0x08, 0x02, 0x00, 0x00, 0x00, 0xff, 0x80, 0x02, 0x03,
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
      ctx, resolveBackend: () => backend, getCaptureStore: () => captureStore, getGuardStore: () => guardStore,
    })
    const started = performance.now()
    const outcome = await verifier.schedule({
      requestId: 'req-idea-1', sessionId: sid, targetLabel: 'screen', actionKind: 'click', deliveredAt: started,
      baseline: {
        roiPoint: { x: 100, y: 100 },
        roi: {
          luma: beforeLuma,
          roiBounds: { left: 36, top: 36, width: 128, height: 128 },
          captureMs: 1,
          fallbackUsed: false,
        },
      },
      fusedScreenshotMode: 'cruise', skydive: true, signal: new AbortController().signal,
    }).promise
    expect(outcome).toMatchObject({ status: 'verified', changed: true, verificationSource: 'roi' })
    expect(probeCount).toBe(2)
    expect(performance.now() - started).toBeLessThan(140)
    await ctx.fiber.dispose()
  })
})
