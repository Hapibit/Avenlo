import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { LocalAttachmentStore } from '@deepseek-ai/dsh-attachment-local'
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import { requireSharp } from '../../../attachment/attachment-local/src/sharp.ts'
import { ObservationCaptureStore } from '../src/capture-store.ts'
import { budgetFrameDims, encodeBudgetFrame, encodePreviewJpegLocal, fitsDeepSeekBudget, SKYDIVE_CAPTURE_MAX_DIMENSION } from '../src/frame-budget.ts'
import { ObservationStateRegistry } from '../src/state.ts'
import { dedupAndPersistScreenshot, processZoomMedia } from '../src/tools-capture.ts'
import { resolvePostActionDiagnosticHint } from '../src/tools-verify.ts'
import { mapImageCoordsToScreen } from '../src/ui-tree-utils.ts'

describe('frame-budget (DeepSeek 1024-token budget)', () => {
  it('fits 2560x1440 (>=1700), 2560x1600 (1624-1650), keeps 1024x768 unchanged, rejects 1568x1176', () => {
    const qhd = budgetFrameDims(2560, 1440)
    expect(fitsDeepSeekBudget(qhd.width, qhd.height)).toBe(true)
    expect(Math.max(qhd.width, qhd.height)).toBeGreaterThanOrEqual(1700)

    const wqxga = budgetFrameDims(2560, 1600)
    expect(fitsDeepSeekBudget(wqxga.width, wqxga.height)).toBe(true)
    expect(wqxga.width).toBeGreaterThanOrEqual(1624)
    expect(wqxga.width).toBeLessThanOrEqual(1650)

    expect(budgetFrameDims(1024, 768)).toEqual({ width: 1024, height: 768 })
    expect(fitsDeepSeekBudget(1568, 1176)).toBe(false)

    for (const [w, h] of [[2560, 1440], [2560, 1600], [1600, 1200], [2560, 1080], [1600, 1600]] as const) {
      const fitted = budgetFrameDims(w, h)
      expect(fitsDeepSeekBudget(fitted.width, fitted.height)).toBe(true)
      const expectedShort = (Math.min(w, h) * Math.max(fitted.width, fitted.height)) / Math.max(w, h)
      expect(Math.abs(Math.min(fitted.width, fitted.height) - expectedShort)).toBeLessThanOrEqual(1)
    }

    // Coordinate mapping from budgeted output back to physical 2560x1440 bottom-right corner within <=2px.
    const mapped = mapImageCoordsToScreen(qhd.width - 1, qhd.height - 1, {
      captureLeft: 0, captureTop: 0,
      cropWidth: 2560, cropHeight: 1440,
      outputWidth: qhd.width, outputHeight: qhd.height,
      capturedAt: new Date().toISOString(),
    })
    expect(Math.abs(mapped.x - 2559)).toBeLessThanOrEqual(2)
    expect(Math.abs(mapped.y - 1439)).toBeLessThanOrEqual(2)
  })

  it('binary-search budgetFrameDims matches linear scan exactly across >100 resolutions', () => {
    const linearOracle = (srcWidth: number, srcHeight: number): { readonly width: number; readonly height: number } => {
      const w = Math.max(1, Math.round(srcWidth))
      const h = Math.max(1, Math.round(srcHeight))
      if (fitsDeepSeekBudget(w, h)) return { width: w, height: h }
      const isLand = w >= h
      const longSrc = isLand ? w : h
      const shortSrc = isLand ? h : w
      for (let longEdge = Math.min(longSrc, SKYDIVE_CAPTURE_MAX_DIMENSION); longEdge >= 1; longEdge -= 1) {
        const shortEdge = Math.max(1, Math.ceil((shortSrc * longEdge) / longSrc))
        const cw = isLand ? longEdge : shortEdge
        const ch = isLand ? shortEdge : longEdge
        if (fitsDeepSeekBudget(cw, ch)) return { width: cw, height: ch }
      }
      return { width: 1, height: 1 }
    }

    const widths = [1, 14, 15, 42, 320, 640, 800, 1024, 1280, 1366, 1568, 1600, 1920, 2048, 2560, 3440, 3840, 5120, 7680]
    const heights = [1, 42, 480, 720, 768, 900, 1080, 1176, 1200, 1440, 1600, 2160, 4320]
    let checked = 0
    for (const w of widths) {
      for (const h of heights) {
        expect(budgetFrameDims(w, h), `${String(w)}x${String(h)}`).toEqual(linearOracle(w, h))
        checked += 1
      }
    }
    expect(checked).toBeGreaterThanOrEqual(100)
    expect(budgetFrameDims(Number.NaN, 1080)).toEqual({ width: 1, height: 1 })
    expect(budgetFrameDims(1920, Number.NaN)).toEqual({ width: 1, height: 1 })
  })

  it('Skydive 3-state hint: no "勿重复" for press_key/full-screen MAD; emits hint for click with ROI evidence', () => {
    const keyHint = resolvePostActionDiagnosticHint({
      actionKind: 'press_key', skydive: true, targetLabel: 'screen', coordinateSpace: 'screen',
      hasCoordinates: false, usedElementId: false,
      postActionDiff: { changed: false, verificationSource: 'mad', visualDiffMad: 0.001 },
    })
    expect(keyHint).toBeUndefined()

    const clickFullMadHint = resolvePostActionDiagnosticHint({
      actionKind: 'click', skydive: true, targetLabel: 'screen', coordinateSpace: 'screen',
      hasCoordinates: true, usedElementId: false,
      postActionDiff: { changed: false, verificationSource: 'mad', visualDiffMad: 0.001 },
    })
    expect(clickFullMadHint).toBeUndefined()

    const clickRoiHint = resolvePostActionDiagnosticHint({
      actionKind: 'click', skydive: true, targetLabel: 'screen', coordinateSpace: 'screen',
      hasCoordinates: true, usedElementId: false,
      postActionDiff: {
        changed: false, verificationSource: 'mad', visualDiffMad: 0.001,
        roiDiff: {
          changed: false, mad: 0.001, changedRatio: 0, captureMs: 1,
          roiBounds: { left: 0, top: 0, width: 128, height: 128 },
          fallbackUsed: false,
        },
      },
    })
    expect(clickRoiHint).toContain('勿重复')

    const roiDiff = {
      changed: false, mad: 0.001, changedRatio: 0, captureMs: 1,
      roiBounds: { left: 0, top: 0, width: 128, height: 128 },
      fallbackUsed: false,
    }
    for (const actionKind of ['hover', 'scroll', 'batch'] as const) {
      expect(resolvePostActionDiagnosticHint({
        actionKind, skydive: true, targetLabel: 'screen', coordinateSpace: 'screen',
        hasCoordinates: true, usedElementId: false,
        postActionDiff: { changed: false, verificationSource: 'mad', visualDiffMad: 0.001, roiDiff },
      })).toBeUndefined()
    }
    for (const actionKind of ['double_click', 'triple_click'] as const) {
      expect(resolvePostActionDiagnosticHint({
        actionKind, skydive: true, targetLabel: 'screen', coordinateSpace: 'screen',
        hasCoordinates: true, usedElementId: false,
        postActionDiff: { changed: false, verificationSource: 'mad', visualDiffMad: 0.001, roiDiff },
      })).toContain('勿重复')
    }
  })

  it('persists over-budget 1920x1080 PNG via bound LocalAttachmentStore.encodePreviewJpeg', async () => {
    const dshHome = await mkdtemp(join(tmpdir(), 'dsh-frame-budget-'))
    const ctx = new Context()
    const states = new ObservationStateRegistry(ctx)
    try {
      new LocalAttachmentStore(ctx, { dshHome })
      const sharp = requireSharp()
      const raw = await sharp({ create: { width: 1920, height: 1080, channels: 4, background: 'white' } }).png().toBuffer()
      const captureStore = new ObservationCaptureStore()
      const sid = SessionId('frame-budget-png')
      const res = await dedupAndPersistScreenshot({
        previous: undefined,
        localOcr: undefined,
        ctx,
        states,
        captureStore,
        sessionId: sid,
        targetKey: 'screen',
        expectedGeneration: states.generation(sid),
        includeScreenshot: true,
        imageCapable: true,
        persistScreenshot: true,
        compressLargePng: true,
        useBudgetFrame: true,
        somAnnotatedActive: false,
        inspection: {
          target: 'screen',
          screenshotPng: raw,
          captureGeometry: {
            captureLeft: 0, captureTop: 0,
            cropWidth: 1920, cropHeight: 1080,
            outputWidth: 1920, outputHeight: 1080,
            capturedAt: new Date().toISOString(),
          },
        },
        signal: new AbortController().signal,
      })
      expect(res.screenshotOmittedReason).toBeUndefined()
      expect(res.screenshotRef).toBeDefined()
      expect(res.screenshotRef?.mediaType).toBe('image/jpeg')
      expect(res.activeGeometry).toBeDefined()
      expect(fitsDeepSeekBudget(res.activeGeometry!.outputWidth, res.activeGeometry!.outputHeight)).toBe(true)
    } finally {
      await states.dispose()
      await ctx.fiber.dispose().catch(() => undefined)
      await rm(dshHome, { recursive: true, force: true })
    }
  })

  it('prefers decoded image dimensions over stale hints and re-encodes over-budget JPEG', async () => {
    const dshHome = await mkdtemp(join(tmpdir(), 'dsh-frame-budget-jpeg-'))
    const ctx = new Context()
    try {
      const store = new LocalAttachmentStore(ctx, { dshHome })
      const sharp = requireSharp()
      const jpegBytes = await sharp({ create: { width: 1920, height: 1080, channels: 3, background: 'white' } }).jpeg().toBuffer()
      const encoded = await encodeBudgetFrame(store, jpegBytes, 100, 100)
      expect(encoded).toBeDefined()
      expect(encoded?.mediaType).toBe('image/jpeg')
      const meta = await sharp(encoded!.data).metadata()
      expect(meta.width).toBeDefined()
      expect(meta.height).toBeDefined()
      expect(fitsDeepSeekBudget(meta.width, meta.height)).toBe(true)
    } finally {
      await ctx.fiber.dispose().catch(() => undefined)
      await rm(dshHome, { recursive: true, force: true })
    }
  })

  it('guards mediaTypes, abort retry, unknown magic, and webp re-encoding', async () => {
    const dshHome = await mkdtemp(join(tmpdir(), 'dsh-frame-budget-edge-'))
    const ctx = new Context()
    try {
      const store = new LocalAttachmentStore(ctx, { dshHome })
      const sharp = requireSharp()
      const webpBytes = await sharp({ create: { width: 1920, height: 1080, channels: 3, background: 'white' } }).webp().toBuffer()
      let calls = 0
      const noJpeg = await encodeBudgetFrame(
        {
          imageLimits: { mediaTypes: ['image/png'] },
          encodePreviewJpeg: async () => { calls += 1; return webpBytes },
        },
        webpBytes,
      )
      expect(noJpeg).toBeUndefined()
      expect(calls).toBe(0)

      const ac = new AbortController()
      let abortCalls = 0
      const aborted = await encodeBudgetFrame(
        { encodePreviewJpeg: async () => { abortCalls += 1; ac.abort(); return undefined } },
        webpBytes,
        undefined,
        undefined,
        ac.signal,
      )
      expect(aborted).toBeUndefined()
      expect(abortCalls).toBe(1)

      const unknown = await encodeBudgetFrame(store, new Uint8Array([1, 2, 3, 4]))
      expect(unknown).toBeUndefined()

      const reencoded = await encodeBudgetFrame(store, webpBytes)
      expect(reencoded?.mediaType).toBe('image/jpeg')
      const meta = await sharp(reencoded!.data).metadata()
      expect(fitsDeepSeekBudget(meta.width, meta.height)).toBe(true)
    } finally {
      await ctx.fiber.dispose().catch(() => undefined)
      await rm(dshHome, { recursive: true, force: true })
    }
  })

  it('does not reuse detail:high standard cache for budget frames, and reuses budget cache without encoding', async () => {
    const dshHome = await mkdtemp(join(tmpdir(), 'dsh-frame-budget-cache-'))
    const ctx = new Context()
    const states = new ObservationStateRegistry(ctx)
    try {
      const store = new LocalAttachmentStore(ctx, { dshHome })
      const sharp = requireSharp()
      const raw = await sharp({ create: { width: 1920, height: 1080, channels: 4, background: 'white' } }).png().toBuffer()
      const captureStore = new ObservationCaptureStore()
      const sid = SessionId('frame-budget-cache')
      const inspection = {
        target: 'screen',
        screenshotPng: raw,
        captureGeometry: {
          captureLeft: 0, captureTop: 0,
          cropWidth: 1920, cropHeight: 1080,
          outputWidth: 1920, outputHeight: 1080,
          capturedAt: new Date().toISOString(),
        },
      }
      const highRes = await dedupAndPersistScreenshot({
        previous: undefined, localOcr: undefined, ctx, states, captureStore, sessionId: sid,
        targetKey: 'screen', expectedGeneration: states.generation(sid), includeScreenshot: true,
        imageCapable: true, persistScreenshot: true, compressLargePng: false, useBudgetFrame: false,
        somAnnotatedActive: false, inspection, signal: new AbortController().signal,
      })
      const highPrev = captureStore.getLastScreenshot(sid)
      expect(highPrev?.fused?.mode).toBe('standard')
      expect(highRes.screenshotRef?.width).toBe(1920)

      const budgetRes = await dedupAndPersistScreenshot({
        previous: highPrev, requireReference: true, localOcr: undefined, ctx, states, captureStore, sessionId: sid,
        targetKey: 'screen', expectedGeneration: states.generation(sid), includeScreenshot: true,
        imageCapable: true, persistScreenshot: true, compressLargePng: true, useBudgetFrame: true,
        somAnnotatedActive: false, inspection, signal: new AbortController().signal,
      })
      expect(budgetRes.screenshotRef?.mediaType).toBe('image/jpeg')
      expect(budgetRes.screenshotRef?.attachmentId).not.toBe(highRes.screenshotRef?.attachmentId)
      const budgetPrev = captureStore.getLastScreenshot(sid)
      expect(budgetPrev?.fused?.mode).toBe('budget')

      const storeWithEncoder = store as LocalAttachmentStore & {
        encodePreviewJpeg?: (data: Uint8Array, maxBytes: number, maxSide?: number) => Promise<Uint8Array | undefined>
      }
      const origEncode = storeWithEncoder.encodePreviewJpeg?.bind(store) ?? encodePreviewJpegLocal
      let encodeCalls = 0
      storeWithEncoder.encodePreviewJpeg = async (data, maxBytes, maxSide) => {
        encodeCalls += 1
        return origEncode(data, maxBytes, maxSide)
      }
      const reusedRes = await dedupAndPersistScreenshot({
        previous: budgetPrev, requireReference: true, localOcr: undefined, ctx, states, captureStore, sessionId: sid,
        targetKey: 'screen', expectedGeneration: states.generation(sid), includeScreenshot: true,
        imageCapable: true, persistScreenshot: true, compressLargePng: true, useBudgetFrame: true,
        somAnnotatedActive: false, inspection, signal: new AbortController().signal,
      })
      expect(reusedRes.screenshotRef?.attachmentId).toBe(budgetRes.screenshotRef?.attachmentId)
      expect(encodeCalls).toBe(0)
      expect(budgetPrev?.attachmentId).toBeUndefined()

      // Non-Skydive detail:high must NOT reuse a lossy budget JPEG as unchanged.
      const highAfterBudget = await dedupAndPersistScreenshot({
        previous: budgetPrev, localOcr: undefined, ctx, states, captureStore, sessionId: sid,
        targetKey: 'screen', expectedGeneration: states.generation(sid), includeScreenshot: true,
        imageCapable: true, persistScreenshot: true, compressLargePng: false, useBudgetFrame: false,
        somAnnotatedActive: false, inspection, signal: new AbortController().signal,
      })
      expect(highAfterBudget.screenshotUnchanged).toBe(false)
      expect(highAfterBudget.screenshotRef?.width).toBe(1920)
    } finally {
      await states.dispose()
      await ctx.fiber.dispose().catch(() => undefined)
      await rm(dshHome, { recursive: true, force: true })
    }
  })

  it('processZoomMedia resizes oversized crops (1920x1080) to budget JPEG with aligned activeGeometry and keeps small crops (600x400) as PNG', async () => {
    const dshHome = await mkdtemp(join(tmpdir(), 'dsh-frame-budget-zoom-'))
    const ctx = new Context()
    const states = new ObservationStateRegistry(ctx)
    try {
      new LocalAttachmentStore(ctx, { dshHome })
      ctx.provide('llm', {
        resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }),
      } as never)
      const sharp = requireSharp()
      const captureStore = new ObservationCaptureStore()
      const sid = SessionId('frame-budget-zoom')
      const mockAgent = {
        options: { provider: 'mock', model: 'mock-vision' },
        session: { id: sid, requestHeader: () => ({ config: { provider: 'mock', model: 'mock-vision' } }) },
      } as never

      const bigPng = await sharp({ create: { width: 1920, height: 1080, channels: 4, background: 'white' } }).png().toBuffer()
      const bigOut = await processZoomMedia({
        ctx,
        agent: mockAgent,
        states,
        captureStore,
        sessionId: sid,
        expectedGeneration: states.generation(sid),
        input: { x1: 0, y1: 0, x2: 1920, y2: 1080 },
        screenshotPng: bigPng,
        captureGeometry: {
          captureLeft: 0, captureTop: 0,
          cropWidth: 1920, cropHeight: 1080,
          outputWidth: 1920, outputHeight: 1080,
          capturedAt: new Date().toISOString(),
        },
        grounderProvider: undefined,
        ocrProvider: undefined,
        signal: new AbortController().signal,
      })
      expect(bigOut.screenshotRef?.mediaType).toBe('image/jpeg')
      expect(bigOut.activeGeometry).toBeDefined()
      expect(bigOut.activeGeometry!.outputWidth).toBe(bigOut.screenshotRef!.width)
      expect(bigOut.activeGeometry!.outputHeight).toBe(bigOut.screenshotRef!.height)
      expect(fitsDeepSeekBudget(bigOut.activeGeometry!.outputWidth, bigOut.activeGeometry!.outputHeight)).toBe(true)
      expect(captureStore.getLastZoomScreenshot(sid)?.attachmentId).toBeUndefined()

      const smallPng = await sharp({ create: { width: 600, height: 400, channels: 4, background: 'white' } }).png().toBuffer()
      const smallOut = await processZoomMedia({
        ctx,
        agent: mockAgent,
        states,
        captureStore,
        sessionId: sid,
        expectedGeneration: states.generation(sid),
        input: { x1: 100, y1: 100, x2: 700, y2: 500 },
        screenshotPng: smallPng,
        captureGeometry: {
          captureLeft: 100, captureTop: 100,
          cropWidth: 600, cropHeight: 400,
          outputWidth: 600, outputHeight: 400,
          capturedAt: new Date().toISOString(),
        },
        grounderProvider: undefined,
        ocrProvider: undefined,
        signal: new AbortController().signal,
      })
      expect(smallOut.screenshotRef?.mediaType).toBe('image/png')
      expect(smallOut.activeGeometry?.outputWidth).toBe(600)
      expect(smallOut.activeGeometry?.outputHeight).toBe(400)
      expect(captureStore.getLastZoomScreenshot(sid)?.attachmentId).toBe(smallOut.screenshotRef?.attachmentId)
    } finally {
      await states.dispose()
      await ctx.fiber.dispose().catch(() => undefined)
      await rm(dshHome, { recursive: true, force: true })
    }
  })

  it('compressLargePng passes explicit maxSide (capped at 1568) into encodePreviewJpeg', async () => {
    const dshHome = await mkdtemp(join(tmpdir(), 'dsh-frame-budget-maxside-'))
    const ctx = new Context()
    const states = new ObservationStateRegistry(ctx)
    try {
      const store = new LocalAttachmentStore(ctx, { dshHome })
      const sharp = requireSharp()
      // Generate a noisy PNG > 260 KiB so compressLargePng triggers encodePreviewJpeg.
      const noise1920 = Buffer.alloc(1920 * 1080 * 3)
      for (let i = 0; i < noise1920.length; i += 1) noise1920[i] = (i * 73 + (i >> 5) * 31) & 0xff
      const largePng = await sharp(noise1920, { raw: { width: 1920, height: 1080, channels: 3 } }).png({ compressionLevel: 0 }).toBuffer()
      expect(largePng.byteLength).toBeGreaterThan(260 * 1024)

      const storeWithEncoder = store as LocalAttachmentStore & {
        encodePreviewJpeg?: (data: Uint8Array, maxBytes: number, maxSide?: number) => Promise<Uint8Array | undefined>
      }
      const origEncode = storeWithEncoder.encodePreviewJpeg?.bind(store) ?? encodePreviewJpegLocal
      const seenMaxSides: Array<number | undefined> = []
      storeWithEncoder.encodePreviewJpeg = async (data, maxBytes, maxSide) => {
        seenMaxSides.push(maxSide)
        return origEncode(data, maxBytes, maxSide)
      }
      const captureStore = new ObservationCaptureStore()
      const sid = SessionId('frame-budget-maxside')
      const res = await dedupAndPersistScreenshot({
        previous: undefined,
        localOcr: undefined,
        ctx,
        states,
        captureStore,
        sessionId: sid,
        targetKey: 'screen',
        expectedGeneration: states.generation(sid),
        includeScreenshot: true,
        imageCapable: true,
        persistScreenshot: true,
        compressLargePng: true,
        useBudgetFrame: false,
        somAnnotatedActive: false,
        inspection: {
          target: 'screen',
          screenshotPng: largePng,
          captureGeometry: {
            captureLeft: 0, captureTop: 0,
            cropWidth: 1920, cropHeight: 1080,
            outputWidth: 1920, outputHeight: 1080,
            capturedAt: new Date().toISOString(),
          },
        },
        signal: new AbortController().signal,
      })
      expect(res.screenshotOmittedReason).toBeUndefined()
      expect(seenMaxSides).toEqual([1568])

      const noise1200 = Buffer.alloc(1200 * 800 * 3)
      for (let i = 0; i < noise1200.length; i += 1) noise1200[i] = (i * 53 + (i >> 4) * 17) & 0xff
      const smallLargePng = await sharp(noise1200, { raw: { width: 1200, height: 800, channels: 3 } })
        .png({ compressionLevel: 0 }).toBuffer()
      expect(smallLargePng.byteLength).toBeGreaterThan(260 * 1024)
      seenMaxSides.length = 0
      const res2 = await dedupAndPersistScreenshot({
        previous: undefined,
        localOcr: undefined,
        ctx,
        states,
        captureStore,
        sessionId: SessionId('frame-budget-maxside-2'),
        targetKey: 'screen',
        expectedGeneration: states.generation(SessionId('frame-budget-maxside-2')),
        includeScreenshot: true,
        imageCapable: true,
        persistScreenshot: true,
        compressLargePng: true,
        useBudgetFrame: false,
        somAnnotatedActive: false,
        inspection: {
          target: 'screen',
          screenshotPng: smallLargePng,
          captureGeometry: {
            captureLeft: 0, captureTop: 0,
            cropWidth: 1200, cropHeight: 800,
            outputWidth: 1200, outputHeight: 800,
            capturedAt: new Date().toISOString(),
          },
        },
        signal: new AbortController().signal,
      })
      expect(res2.screenshotOmittedReason).toBeUndefined()
      expect(seenMaxSides).toEqual([1200])
    } finally {
      await states.dispose()
      await ctx.fiber.dispose().catch(() => undefined)
      await rm(dshHome, { recursive: true, force: true })
    }
  })
})
