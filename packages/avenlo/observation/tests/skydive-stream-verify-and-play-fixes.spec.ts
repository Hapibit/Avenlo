import { Context } from '@deepseek-ai/cordis'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, onTestFinished } from 'vitest'
import { ObservationCaptureStore } from '../src/capture-store.ts'
import { SkydiveInputVerificationService } from '../src/skydive-input-verify.ts'
import { KEYBOARD_FULLSCREEN_MAD_THRESHOLD, POST_ACTION_MAD_CHANGE_THRESHOLD, resolvePostActionDiff } from '../src/tools-verify-roi.ts'
import type { CaptureGeometry, ObservationBackend } from '../src/types.ts'

const TINY_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
])

describe('Skydive fullscreen keyboard MAD verification', () => {
  it('verifies 2048-style small fullscreen keyboard MAD changes (0.0033-0.0059) as changed:true while ignoring blinking-cursor noise (0.0002)', async () => {
    const makeLuma = (changedPixels: number, delta: number) => {
      const arr = new Uint8Array(64 * 36).fill(100)
      for (let i = 0; i < changedPixels; i += 1) arr[i] = 100 + delta
      return arr
    }
    const beforeLuma = makeLuma(0, 0)
    const tileMoveLuma = makeLuma(22, 100)
    const cursorBlinkLuma = makeLuma(1, 20)

    expect(POST_ACTION_MAD_CHANGE_THRESHOLD).toBe(0.015)
    expect(KEYBOARD_FULLSCREEN_MAD_THRESHOLD).toBe(0.0025)
    const tileBackend: ObservationBackend = {
      listWindows: async () => [],
      inspectScreen: async () => ({ target: 'screen', windows: [] }),
      sampleWatchThumbnail: async () => ({ target: 'screen', luma64x36: tileMoveLuma }),
    }
    expect((await resolvePostActionDiff(tileBackend, 'screen', { luma: beforeLuma }, new AbortController().signal, { skipUiaProbe: true })).changed).toBe(false)
    expect((await resolvePostActionDiff(tileBackend, 'screen', { luma: beforeLuma }, new AbortController().signal, {
      skipUiaProbe: true, madThreshold: KEYBOARD_FULLSCREEN_MAD_THRESHOLD,
    })).changed).toBe(true)

    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    const sid = SessionId('sess-2048-verify')
    const store = new ObservationCaptureStore()
    const geom: CaptureGeometry = {
      captureLeft: 0, captureTop: 0, cropWidth: 1, cropHeight: 1, outputWidth: 1, outputHeight: 1,
      capturedAt: new Date().toISOString(),
    }
    const pngBefore = new Uint8Array(TINY_PNG)
    const pngAfter = new Uint8Array(TINY_PNG)
    pngAfter[pngAfter.length - 1] = 0x83
    store.setLastScreenshot(sid, { png: pngBefore, targetKey: 'screen', geometry: geom, expiresAt: Date.now() + 60_000 })
    ctx.provide('attachments' as never, {
      imageLimits: { maxImageBytes: 5_000_000, maxMessageImageBytes: 10_000_000, maxImagesPerMessage: 4, mediaTypes: ['image/png'] },
      saveImage: async () => ({ attachmentId: AttachmentId('att-after'), mediaType: 'image/png', bytes: pngAfter.byteLength, width: 1, height: 1 }),
    } as never)

    let currentThumb = tileMoveLuma
    const svc = new SkydiveInputVerificationService({
      ctx,
      resolveBackend: () => ({
        listWindows: async () => [],
        inspectScreen: async () => ({ target: 'screen', windows: [], screenshotPng: pngAfter, captureGeometry: geom }),
        sampleWatchThumbnail: async () => ({ target: 'screen', luma64x36: currentThumb }),
      }),
      getCaptureStore: () => store,
      getGuardStore: () => undefined,
    })
    expect(await svc.schedule({
      requestId: 'req-2048-move', sessionId: sid, targetLabel: 'screen', actionKind: 'press_key',
      deliveredAt: performance.now(), baseline: { luma: beforeLuma }, skipUiaProbe: true, settleMs: 0,
      fusedScreenshotMode: 'standard', signal: new AbortController().signal,
    }).promise).toMatchObject({ status: 'verified', changed: true, verificationSource: 'mad' })

    currentThumb = cursorBlinkLuma
    store.setLastScreenshot(sid, { png: pngBefore, targetKey: 'screen', geometry: geom, expiresAt: Date.now() + 60_000 })
    expect(await svc.schedule({
      requestId: 'req-2048-blink', sessionId: sid, targetLabel: 'screen', actionKind: 'press_key',
      deliveredAt: performance.now(), baseline: { luma: beforeLuma }, skipUiaProbe: true, settleMs: 0,
      fusedScreenshotMode: 'standard', signal: new AbortController().signal,
    }).promise).toMatchObject({ status: 'verified', changed: false, verificationSource: 'mad' })
  })
})
