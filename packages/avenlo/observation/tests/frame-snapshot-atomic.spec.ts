import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createLocalObservationBackend, mapImageCoordsToScreen } from '../src/backend.ts'
import { ObservationCaptureStore, readEncodedImageDimensions } from '../src/capture-store.ts'
import {
  attachFrameOcr,
  commitAtomicFrame,
  getFreshStandardFrame,
  hasConsistentFrame,
  patchFrameSha256,
} from '../src/frame-snapshot.ts'
import { createDualLayerOcrService } from '../src/ocr-pipeline.ts'
import type { CaptureGeometry } from '../src/types.ts'

const TINY_PNG_A = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
])
const TINY_PNG_B = new Uint8Array([...TINY_PNG_A.slice(0, 32), 0x88])

function makeGeo(width: number, height: number): CaptureGeometry {
  return {
    captureLeft: 0,
    captureTop: 0,
    cropWidth: 2560,
    cropHeight: 1440,
    outputWidth: width,
    outputHeight: height,
    capturedAt: new Date().toISOString(),
  }
}

describe('Atomic frame snapshots & live Win32/PP-OCRv5 smoke', () => {
  it('keeps geometry, screenshot, OCR, and SHA-256 strictly synchronized across alternating resolutions', () => {
    const store = new ObservationCaptureStore()
    const sid = SessionId('atomic-frame-smoke')
    const owner = {}

    const geo1280 = makeGeo(1280, 720)
    const ref1280 = {
      attachmentId: AttachmentId('sha256:' + 'a'.repeat(64)),
      mediaType: 'image/png' as const,
      bytes: TINY_PNG_A.byteLength,
      width: 1280,
      height: 720,
    }
    commitAtomicFrame(store, sid, {
      targetKey: 'screen',
      geometry: geo1280,
      png: TINY_PNG_A,
      fused: { owner, mode: 'standard', ref: ref1280 },
      attachmentId: ref1280.attachmentId,
    })

    const shot1280 = store.getLastScreenshot(sid)
    if (!shot1280) throw new Error('missing shot1280')
    expect(shot1280.geometry).toEqual(geo1280)
    expect(store.getGeometry(sid, 'screen')).toEqual(geo1280)
    expect(hasConsistentFrame(store, sid, 'screen', ref1280.attachmentId)).toBe(true)
    expect(getFreshStandardFrame(store, sid, 'screen')?.image.attachmentId).toBe(ref1280.attachmentId)

    const geo896 = makeGeo(896, 504)
    const ref896 = {
      attachmentId: AttachmentId('sha256:' + 'b'.repeat(64)),
      mediaType: 'image/png' as const,
      bytes: TINY_PNG_B.byteLength,
      width: 896,
      height: 504,
    }
    commitAtomicFrame(store, sid, {
      targetKey: 'screen',
      geometry: geo896,
      png: TINY_PNG_B,
      fused: { owner, mode: 'standard', ref: ref896 },
      attachmentId: ref896.attachmentId,
    })

    expect(store.getGeometry(sid, 'screen')).toEqual(geo896)
    expect(store.getLastScreenshot(sid)?.geometry).toEqual(geo896)
    expect(hasConsistentFrame(store, sid, 'screen', ref1280.attachmentId)).toBe(false)
    expect(hasConsistentFrame(store, sid, 'screen', ref896.attachmentId)).toBe(true)
    expect(getFreshStandardFrame(store, sid, 'screen')?.image.attachmentId).toBe(ref896.attachmentId)

    expect(attachFrameOcr(store, sid, shot1280, {
      fullText: 'stale',
      lines: [],
      provider: { id: 'test-ocr', recognizePng: async () => ({ ok: false, elapsedMs: 0, fullText: '', lines: [] }) },
    })).toBe(false)
    expect(store.getLastScreenshot(sid)?.localOcr).toBeUndefined()
    expect(patchFrameSha256(store, sid, shot1280, 'stale-sha')).toBe(false)
    expect(store.getLastScreenshot(sid)?.sha256).toBeUndefined()

    const shot896 = store.getLastScreenshot(sid)
    if (!shot896) throw new Error('missing shot896')
    expect(patchFrameSha256(store, sid, shot896, 'fresh-sha')).toBe(true)
    expect(store.getLastScreenshot(sid)?.sha256).toBe('fresh-sha')
    // Late OCR must still attach cleanly after patchFrameSha256 preserved the frame token!
    expect(attachFrameOcr(store, sid, shot896, {
      fullText: 'late-ocr-ok',
      lines: [],
      provider: { id: 'test-ocr', recognizePng: async () => ({ ok: false, elapsedMs: 0, fullText: '', lines: [] }) },
    })).toBe(true)
    expect(store.getLastScreenshot(sid)?.localOcr?.fullText).toBe('late-ocr-ok')
    // Refreshing geometry capturedAt with identical bytes/bounds must keep warm frame checks valid.
    commitAtomicFrame(store, sid, {
      targetKey: 'screen',
      geometry: { ...geo896, capturedAt: new Date(Date.now() + 100).toISOString() },
      deleteGeometryWhenMissing: false,
      png: TINY_PNG_B,
      skipScreenshotIfMatched: true,
    })
    expect(hasConsistentFrame(store, sid, 'screen', ref896.attachmentId)).toBe(true)
  })

  it.skipIf(process.platform !== 'win32')(
    'captures a live Win32 frame, commits atomically, verifies coordinate mapping, and runs PP-OCRv5 over real >64KB IPC',
    async () => {
      const backend = createLocalObservationBackend({ enableControl: false })
      const store = new ObservationCaptureStore()
      const sid = SessionId('live-win32-smoke')
      const sig = new AbortController().signal
      const runtimeDirectory = resolve(process.cwd(), 'apps/desktop/.desktop-build/downloads/ocr-runtime-win-x64-v1')
      const modelDirectory = resolve(process.cwd(), 'apps/desktop/.desktop-build/downloads/ocr-models-ppocrv5-v1')
      const ocrService = existsSync(runtimeDirectory) && existsSync(modelDirectory)
        ? createDualLayerOcrService({
          primaryEngine: 'paddle_ocr_v5_onnx',
          runtimeDirectory,
          modelDirectory,
          layer2TimeoutMs: 15_000,
        })
        : undefined
      try {
        const inspected = await backend.inspectScreen(
          { target: 'screen', includeScreenshot: true, includeUiTree: false, maxDimension: 1280 },
          sig,
        )
        const png = inspected.screenshotPng
        const geo = inspected.captureGeometry
        if (!png || !geo) throw new Error('live Win32 inspectScreen returned no screenshot or geometry')
        const dims = readEncodedImageDimensions(png)
        expect(dims).toEqual({ width: geo.outputWidth, height: geo.outputHeight })

        commitAtomicFrame(store, sid, {
          targetKey: 'screen',
          geometry: geo,
          png,
        })
        expect(store.getGeometry(sid, 'screen')).toEqual(geo)
        expect(store.getLastScreenshot(sid)?.geometry).toEqual(geo)

        const mapped = mapImageCoordsToScreen(geo.outputWidth / 2, geo.outputHeight / 2, geo)
        expect(mapped.x).toBeGreaterThanOrEqual(geo.captureLeft)
        expect(mapped.x).toBeLessThan(geo.captureLeft + geo.cropWidth)
        expect(mapped.y).toBeGreaterThanOrEqual(geo.captureTop)
        expect(mapped.y).toBeLessThan(geo.captureTop + geo.cropHeight)

        if (ocrService !== undefined) {
          expect(png.byteLength).toBeGreaterThan(64 * 1024)
          const ocr = await ocrService.recognizePng(png, sig)
          expect(ocr.ok).toBe(true)
          expect(ocr.engine).toBe('paddle_ocr_v5_onnx')
          expect(ocr.lines.length).toBeGreaterThan(0)
        }
      } finally {
        ocrService?.dispose()
        backend.dispose?.()
      }
    },
    30_000,
  )
})
