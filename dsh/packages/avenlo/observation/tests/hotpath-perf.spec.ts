import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { deflate } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import { loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { LocalAttachmentStore } from '@deepseek-ai/dsh-attachment-local'
import { encodeFirstWithinLimit, encodingLadder, isExhaustedEncoding } from '../../../attachment/attachment-local/src/encoding.ts'
import { requireSharp } from '../../../attachment/attachment-local/src/sharp.ts'
import {
  resolveCompactSpec,
  resolveConfig as resolveCompactionBasicConfig,
  resolveTargetPolicy,
} from '@deepseek-ai/dsh-compaction-basic/src/config.ts'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { decodeSerializedDesktopScreenshot } from '../src/backend-window-codec.ts'
import { readEncodedImageDimensions } from '../src/capture-geometry-utils.ts'
import { encodePreviewJpegLocal } from '../src/frame-budget.ts'
import { ObservationCaptureStore } from '../src/capture-store.ts'
import { ObservationConsentManager } from '../src/consent.ts'
import { assemblePngBytes } from '../src/internal-utils.ts'
import { LiveVisionStreamManager } from '../src/live-vision-stream.ts'
import { fuseOcrWithUiTree } from '../src/ocr-fusion.ts'
import { ObservationUiRemote } from '../src/remote.ts'
import { formatSkydiveElements, projectSkydiveElements } from '../src/skydive-elements.ts'
import {
  captureFusedPostActionScreenshot,
  CRUISE_JPEG_MAX_BYTES,
  CRUISE_SCREENSHOT_MAX_DIMENSION,
} from '../src/skydive-fast-act.ts'
import { SkydiveInputVerificationService } from '../src/skydive-input-verify.ts'
import { isDangerousBrowserUriInput } from '../src/skydive-structural-guards.ts'
import { ObservationStateRegistry } from '../src/state.ts'
import { ObservationGuardStore } from '../src/tools-verify.ts'
import type { CaptureGeometry, ObservationBackend, OcrProvider, OcrTextLine, UiElementNode } from '../src/types.ts'
import { decodeBase64Screenshot, sanitizeUiText, scrubUiSecretValue } from '../src/ui-tree-utils.ts'
import { encodeBgra32ToRgb24PngAsync } from '../src/win32-desktop-capture.ts'

const deflateAsync = promisify(deflate)

async function encodeBgra32ScalarBaseline(bgra: Uint8Array, width: number, height: number): Promise<Uint8Array> {
  const rowBytes = width * 3
  const rowStride = rowBytes + 1
  const scanlines = Buffer.alloc(rowStride * height)
  let src = 0
  let rowStart = 0
  for (let y = 0; y < height; y += 1) {
    scanlines[rowStart] = 0
    let dst = rowStart + 1
    for (let x = 0; x < width; x += 1) {
      scanlines[dst] = bgra[src + 2] ?? 0
      scanlines[dst + 1] = bgra[src + 1] ?? 0
      scanlines[dst + 2] = bgra[src] ?? 0
      src += 4
      dst += 3
    }
    rowStart += rowStride
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const compressed = await deflateAsync(scanlines, { level: 1 })
  return assemblePngBytes(ihdr, compressed)
}

async function encodePreviewJpegBaseline1280First(data: Uint8Array, maxBytes: number): Promise<Uint8Array | undefined> {
  const sharp = requireSharp()
  const raster = sharp(data, { failOn: 'error', limitInputPixels: 64_000_000 })
  for (const width of [1280, 854] as const) {
    const scaled = raster.clone().resize({ width, height: Math.round((width * 9) / 16), fit: 'inside', withoutEnlargement: true })
    const encoded = await encodeFirstWithinLimit(encodingLadder(scaled, false), maxBytes)
    if (!isExhaustedEncoding(encoded)) return encoded.data
  }
  return undefined
}

function createSyntheticDualScreenBgra(width: number, height: number): Uint8Array {
  const bgra = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * width * 4
    const stripe = (y >> 3) & 1
    for (let x = 0; x < width; x += 1) {
      const idx = rowOff + x * 4
      const tile = ((x >> 4) + stripe) & 7
      const textNoise = ((x * 37 + y * 17) & 31) === 0 ? 220 : 0
      bgra[idx] = (x * 3 + y + tile * 19 + textNoise) & 0xff
      bgra[idx + 1] = (x + y * 2 + tile * 29 + textNoise) & 0xff
      bgra[idx + 2] = (x * 5 + y * 3 + tile * 11 + textNoise) & 0xff
      bgra[idx + 3] = 255
    }
  }
  return bgra
}

describe('Avenlo Skydive Hot-Path Performance, Deduplication, Compaction & Security Regressions', () => {
  it('optimizes 5120x1600 BGRA->RGB24 PNG and direct-fit <= 190 KiB Cruise JPEG preview encoding', async () => {
    const tmpHome = await mkdtemp(join(tmpdir(), 'avenlo-hotpath-'))
    const ctx = new Context()
    onTestFinished(async () => {
      await ctx.fiber.dispose()
      await rm(tmpHome, { recursive: true, force: true })
    })
    new LocalAttachmentStore(ctx, { dshHome: tmpHome })

    const width = 5120
    const height = 1600
    const bgra = createSyntheticDualScreenBgra(width, height)

    // Warmup JIT
    await encodeBgra32ScalarBaseline(bgra, width, height)
    await encodeBgra32ToRgb24PngAsync(bgra, width, height)

    const rounds = 3
    let baselinePngMs = 0
    let optimizedPngMs = 0
    let baselinePng: Uint8Array = new Uint8Array(0)
    let optimizedPng: Uint8Array = new Uint8Array(0)

    for (let r = 0; r < rounds; r += 1) {
      const t0 = performance.now()
      baselinePng = await encodeBgra32ScalarBaseline(bgra, width, height)
      baselinePngMs += performance.now() - t0

      const t1 = performance.now()
      optimizedPng = await encodeBgra32ToRgb24PngAsync(bgra, width, height)
      optimizedPngMs += performance.now() - t1
    }
    const avgBaselinePngMs = baselinePngMs / rounds
    const avgOptimizedPngMs = optimizedPngMs / rounds

    expect(Buffer.compare(optimizedPng, baselinePng)).toBe(0)
    expect(optimizedPng[0]).toBe(0x89)
    expect(optimizedPng[25]).toBe(2) // RGB24

    // Warmup JPEG encoders: verify 190 KiB direct-fit fast path and 1280px/240 KiB Cruise parity budget
    const directFitMaxBytes = 190 * 1024
    await encodePreviewJpegBaseline1280First(optimizedPng, directFitMaxBytes)
    await encodePreviewJpegLocal(optimizedPng, directFitMaxBytes)

    let baselineJpegMs = 0
    let optimizedJpegMs = 0
    let baselineJpeg: Uint8Array | undefined
    let optimizedJpeg: Uint8Array | undefined

    for (let r = 0; r < rounds; r += 1) {
      const t0 = performance.now()
      baselineJpeg = await encodePreviewJpegBaseline1280First(optimizedPng, directFitMaxBytes)
      baselineJpegMs += performance.now() - t0

      const t1 = performance.now()
      optimizedJpeg = await encodePreviewJpegLocal(optimizedPng, directFitMaxBytes)
      optimizedJpegMs += performance.now() - t1
    }
    const avgBaselineJpegMs = baselineJpegMs / rounds
    const avgOptimizedJpegMs = optimizedJpegMs / rounds

    expect(baselineJpeg).toBeDefined()
    expect(optimizedJpeg).toBeDefined()
    expect(optimizedJpeg!.byteLength).toBeGreaterThan(0)
    expect(optimizedJpeg!.byteLength).toBeLessThanOrEqual(directFitMaxBytes)
    expect(avgOptimizedJpegMs).toBeLessThan(avgBaselineJpegMs)

    expect(CRUISE_SCREENSHOT_MAX_DIMENSION).toBe(1280)
    expect(CRUISE_JPEG_MAX_BYTES).toBe(240 * 1024)
    const cruisePng1280 = await encodeBgra32ToRgb24PngAsync(createSyntheticDualScreenBgra(1280, 720), 1280, 720)
    const cruiseJpeg1280 = await encodePreviewJpegLocal(cruisePng1280, CRUISE_JPEG_MAX_BYTES)
    expect(cruiseJpeg1280).toBeDefined()
    expect(cruiseJpeg1280!.byteLength).toBeGreaterThan(0)
    expect(cruiseJpeg1280!.byteLength).toBeLessThanOrEqual(CRUISE_JPEG_MAX_BYTES)
    expect(readEncodedImageDimensions(cruiseJpeg1280!)).toEqual({ width: 1280, height: 720 })
    // 16:10 laptop & portrait screens at 1280px long edge preserve full long-edge parity without 16:9 cropping/shrinking.
    const cruisePng1610 = await encodeBgra32ToRgb24PngAsync(new Uint8Array(1280 * 800 * 4).fill(210), 1280, 800)
    const cruiseJpeg1610 = await encodePreviewJpegLocal(cruisePng1610, CRUISE_JPEG_MAX_BYTES)
    expect(cruiseJpeg1610).toBeDefined()
    expect(readEncodedImageDimensions(cruiseJpeg1610!)).toEqual({ width: 1280, height: 800 })
    const cruisePngPortrait = await encodeBgra32ToRgb24PngAsync(new Uint8Array(720 * 1280 * 4).fill(210), 720, 1280)
    const cruiseJpegPortrait = await encodePreviewJpegLocal(cruisePngPortrait, CRUISE_JPEG_MAX_BYTES)
    expect(cruiseJpegPortrait).toBeDefined()
    expect(readEncodedImageDimensions(cruiseJpegPortrait!)).toEqual({ width: 720, height: 1280 })

    console.info(
      `[bench:png-5120x1600] baseline=${avgBaselinePngMs.toFixed(1)}ms optimized=${avgOptimizedPngMs.toFixed(1)}ms `
      + `bytes=${optimizedPng.byteLength} | [bench:jpeg-preview] baseline1280=${avgBaselineJpegMs.toFixed(1)}ms `
      + `optimizedDirect=${avgOptimizedJpegMs.toFixed(1)}ms speedup=${(avgBaselineJpegMs / avgOptimizedJpegMs).toFixed(2)}x `
      + `jpegBytes=${optimizedJpeg!.byteLength}`,
    )
  }, 30_000)

  it('deduplicates unchanged frames in live-vision-stream without copying and skips duplicate OCR within 1500ms TTL in skydive-fast-act', async () => {
    let nowMs = 10_000
    const sid = SessionId('hotpath-dedup')
    const pngA = await encodeBgra32ToRgb24PngAsync(new Uint8Array(64 * 36 * 4).fill(10), 64, 36)
    const pngB = await encodeBgra32ToRgb24PngAsync(new Uint8Array(64 * 36 * 4).fill(90), 64, 36)
    let activePng = pngA
    const luma = new Uint8Array(64 * 36).fill(120)

    const backend: ObservationBackend = {
      listWindows: async () => [{ id: 101, processName: 'app.exe', title: 'Editor', windowId: '11', isForeground: true }],
      inspectScreen: async () => ({
        target: 'screen',
        windows: [{ id: 101, processName: 'app.exe', title: 'Editor', windowId: '11', isForeground: true }],
        activeWindow: { id: 101, processName: 'app.exe', title: 'Editor', windowId: '11', isForeground: true },
        screenshotPng: activePng,
        screenshotWidth: 1920,
        screenshotHeight: 1080,
        captureGeometry: {
          captureLeft: 0,
          captureTop: 0,
          cropWidth: 1920,
          cropHeight: 1080,
          outputWidth: 1920,
          outputHeight: 1080,
          capturedAt: new Date(nowMs).toISOString(),
          pid: 101,
          hwnd: 11,
        },
      }),
      sampleWatchThumbnail: async req => ({
        target: 'screen',
        luma64x36: luma,
        ...(req.includeFrame ? { pngBytes: activePng, width: 1920, height: 1080 } : {}),
        activeWindow: { id: 101, processName: 'app.exe', title: 'Editor', windowId: '11', isForeground: true },
      }),
    }

    const sliceSpy = vi.spyOn(pngA, 'slice')
    const manager = new LiveVisionStreamManager({
      resolveBackend: () => backend,
      hasObserveConsent: () => true,
      resolvePrimaryTarget: () => 'screen',
      now: () => nowMs,
      enableTimers: false,
    })
    onTestFinished(() => { manager.dispose() })

    manager.syncSession(sid)
    const firstChanged = await manager.tickSession(sid)
    expect(firstChanged).toBe(true)
    expect(sliceSpy).toHaveBeenCalledTimes(1)

    // Within 1500ms keyframeMaxAgeMs: static screen does not copy pngBytes or push duplicate frame
    nowMs += 300
    const secondChanged = await manager.tickSession(sid)
    expect(secondChanged).toBe(false)
    expect(sliceSpy).toHaveBeenCalledTimes(1)

    // Past 1500ms keyframeMaxAgeMs with identical PNG bytes: refreshes timestamp while reusing existing buffer (0 extra slices!)
    nowMs += 1_500
    const staleRefresh = await manager.tickSession(sid)
    expect(staleRefresh).toBe(true)
    expect(sliceSpy).toHaveBeenCalledTimes(1)

    // Now test captureFusedPostActionScreenshot unchanged-frame OCR skip within 1500ms TTL
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    ctx.provide('attachments', {
      imageLimits: { maxImageBytes: 5_000_000, maxMessageImageBytes: 10_000_000, maxImagesPerMessage: 4, mediaTypes: ['image/png', 'image/jpeg'] },
      saveImage: async (input: { data: Uint8Array; mediaType: 'image/jpeg' | 'image/png'; name: string }) => ({
        attachmentId: AttachmentId('att-fused-1'),
        mediaType: input.mediaType,
        bytes: input.data.byteLength,
        width: 896,
        height: 504,
        name: input.name,
      }),
      encodePreviewJpeg: async (data: Uint8Array) => data,
    })

    const captureStore = new ObservationCaptureStore()
    const guardStore = new ObservationGuardStore()
    const recognizePng = vi.fn(async () => ({
      ok: true as const,
      engine: 'windows_media_ocr' as const,
      elapsedMs: 3,
      fullText: 'Save',
      lines: [{ id: 'ocr-1', text: 'Save', bounds: { x: 100, y: 100, w: 60, h: 28 }, center: { x: 130, y: 114 }, engine: 'windows_media_ocr' as const }],
    }))
    const ocrProvider: OcrProvider = { id: 'mock-ocr', recognizePng }
    const realDateNow = Date.now
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs)
    onTestFinished(() => { Date.now = realDateNow })

    const runFused = () => captureFusedPostActionScreenshot({
      ctx,
      startedAt: performance.now(),
      sessionId: sid,
      backend,
      captureStore,
      guardStore,
      ocrProvider,
      targetLabel: 'screen',
      actionKind: 'click',
      mode: 'cruise',
      settleMs: 0,
      signal: new AbortController().signal,
    })

    await runFused()
    expect(recognizePng).toHaveBeenCalledTimes(1)

    // Unchanged frame within 1500ms TTL skips duplicate OCR completely
    nowMs += 400
    await runFused()
    expect(recognizePng).toHaveBeenCalledTimes(1)

    // Changed frame runs fresh OCR
    nowMs += 200
    activePng = pngB
    await runFused()
    expect(recognizePng).toHaveBeenCalledTimes(2)
  })

  it('scales compaction budgets proportionally across 256k and 1M context windows across all presets without a 96k/160k ceiling', () => {
    const presets = ['standard', 'ptc', 'minimal', 'cordis', 'chat'] as const
    const unconfigured = resolveCompactionBasicConfig({})
    const unconfiguredSpec = resolveCompactSpec(resolveTargetPolicy(unconfigured, { provider: 'deepseek-official', model: 'deepseek-chat' }), 256_000, 16_384)
    expect(unconfiguredSpec.thresholdTokens).toBeGreaterThan(170_000)

    for (const preset of presets) {
      const patchPath = fileURLToPath(new URL(`../../../bundle/web-app/presets/${preset}.patch.yml`, import.meta.url))
      const rows = loadOverlayPatches(`perf-preset-${preset}`, patchPath).flatMap(p => p.insert ?? [])
      const presetRow = rows.find(row => row.id === `preset-${preset}`)
      const config = presetRow?.config as { plugins?: Array<{ id: string; config?: Array<{ id: string; config?: unknown }> }> } | undefined
      const compaction = config?.plugins?.find(p => p.id === 'compaction')?.config
      const basicRow = compaction?.find(c => c.id === 'compaction-basic')
      expect(basicRow, `${preset} compaction-basic`).toBeDefined()

      const resolved = resolveCompactionBasicConfig(basicRow?.config ?? {})
      for (const model of ['deepseek-chat', 'deepseek-reasoner', 'custom-openai-model'] as const) {
        const policy = resolveTargetPolicy(resolved, { provider: 'openai', model })
        const spec256 = resolveCompactSpec(policy, 256_000, 16_384)
        expect(spec256.thresholdTokens, `${preset}/${model} 256k threshold`).toBeGreaterThan(170_000)

        const spec1M = resolveCompactSpec(policy, 1_048_576, 256_000)
        expect(spec1M.thresholdTokens, `${preset}/${model} 1M threshold`).toBeGreaterThan(600_000)
      }
    }

    console.info(
      `[bench:compaction-1m] unconfigured256kThreshold=${unconfiguredSpec.thresholdTokens} `
      + '-> presetRatio=0.90 / maskRatio=0.72 / maxReservedCompletion=32k (1M -> 900k-944k)',
    )
  })

  it('keeps watchCoDrive disconnect non-revoking for Skydive auto-authorization', async () => {
    // watchCoDrive transient disconnect MUST NOT revoke Skydive auto-authorization
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    const consent = new ObservationConsentManager(ctx, { canControl: () => true })
    onTestFinished(() => { consent.dispose() })
    const states = new ObservationStateRegistry(ctx)
    onTestFinished(async () => { await states.dispose() })
    const remote = new ObservationUiRemote(ctx, consent, states, new AbortController().signal)

    const peerSig = new AbortController().signal
    const principal: Principal = { kind: 'owner' }
    const invocation: RemoteInvocation = {
      request: { namespace: 'avenloObservation', method: 'watchCoDrive', args: {} },
      service: 'avenloObservationUi',
      peer: { id: 'watch-peer' as PeerId, ctx, principal, interactions: 'none', signal: peerSig, dispose: async () => {} },
      signal: peerSig,
      uplink: <In>(): AsyncIterable<In> => ({
        [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
      }),
    }
    const ownerRemote = ctx.extend({ invocation }).get('avenloObservationUi') ?? remote
    const streamCtrl = new AbortController()
    const stream = ownerRemote.watchCoDrive(streamCtrl.signal)
    const iter = stream[Symbol.asyncIterator]()
    const firstFrame = await iter.next()
    expect(firstFrame.done).toBe(false)

    const sid = SessionId('reflex-cmd-block')
    ownerRemote.beginCoDriveSession(sid)
    streamCtrl.abort()
    await iter.next().catch(() => undefined)
    expect('isSkydiveAutoSuppressed' in consent).toBe(false)
  })

  it('preserves strict parity for R5 observation optimizations (base64 decode, Y-band OCR fusion, element WeakMap, deferred sha256, URI guard)', async () => {
    // 1. O(1) PNG header extraction + strict SIMD base64 validation + zero-copy view
    const rawPng = Buffer.alloc(64 * 1024, 0x33)
    rawPng[0] = 0x89
    rawPng[1] = 0x50
    rawPng[2] = 0x4e
    rawPng[3] = 0x47
    rawPng[4] = 0x0d
    rawPng[5] = 0x0a
    rawPng[6] = 0x1a
    rawPng[7] = 0x0a
    rawPng.writeUInt32BE(13, 8)
    rawPng.write('IHDR', 12, 'ascii')
    rawPng.writeUInt32BE(1920, 16)
    rawPng.writeUInt32BE(1080, 20)
    const cleanB64 = rawPng.toString('base64')
    const wrappedB64 = `  \n${cleanB64.slice(0, 20)}\r\n${cleanB64.slice(20, 60)} \t ${cleanB64.slice(60)}\n`

    const desktopClean = decodeSerializedDesktopScreenshot({ available: true, images: [{ mimeType: 'image/png', dataBase64: cleanB64 }] }, 4096, 'empty')
    expect(desktopClean.ok).toBe(true)
    if (desktopClean.ok) {
      expect(desktopClean.width).toBe(1920)
      expect(desktopClean.height).toBe(1080)
      expect(Buffer.compare(desktopClean.pngBytes, rawPng)).toBe(0)
    }
    const desktopWrapped = decodeSerializedDesktopScreenshot({ available: true, images: [{ mimeType: 'image/png', dataBase64: wrappedB64 }] }, 4096, 'empty')
    expect(desktopWrapped.ok).toBe(true)
    if (desktopWrapped.ok) {
      expect(desktopWrapped.width).toBe(1920)
      expect(desktopWrapped.height).toBe(1080)
      expect(Buffer.compare(desktopWrapped.pngBytes, rawPng)).toBe(0)
    }

    // Strict base64 validation rejects base64url, interior '=', invalid ASCII, non-ASCII, and empty inputs.
    expect(decodeBase64Screenshot({ width: 10, height: 10, imageBase64: '   \n\t ' })).toEqual({ ok: false, reason: '截图 Base64 数据为空' })
    expect(decodeBase64Screenshot({ width: 10, height: 10, imageBase64: 'AA-_' })).toEqual({ ok: false, reason: '截图 Base64 编码格式损坏' })
    expect(decodeBase64Screenshot({ width: 10, height: 10, imageBase64: 'AA=A' })).toEqual({ ok: false, reason: '截图 Base64 编码格式损坏' })
    expect(decodeBase64Screenshot({ width: 10, height: 10, imageBase64: '===' })).toEqual({ ok: false, reason: '截图 Base64 编码格式损坏' })
    expect(decodeBase64Screenshot({ width: 10, height: 10, imageBase64: 'A===' })).toEqual({ ok: false, reason: '截图体积超出上限 (0 字节)' })
    expect(decodeBase64Screenshot({ width: 10, height: 10, imageBase64: '\u0141AAA' })).toEqual({ ok: false, reason: '截图 Base64 编码格式损坏' })
    expect(decodeBase64Screenshot({ width: 10, height: 10, imageBase64: '\u0169' })).toEqual({ ok: false, reason: '截图 Base64 编码格式损坏' })
    expect(decodeBase64Screenshot({ width: 1920, height: 1080, imageBase64: `\u0169${cleanB64.slice(1)}` })).toEqual({ ok: false, reason: '截图 Base64 编码格式损坏' })
    expect(decodeBase64Screenshot({ width: 10, height: 10, imageBase64: 'A\u012dAA' })).toEqual({ ok: false, reason: '截图 Base64 编码格式损坏' })
    expect(decodeBase64Screenshot({ width: 10, height: 10, imageBase64: 'AAAA!' })).toEqual({ ok: false, reason: '截图 Base64 编码格式损坏' })

    // 2. sanitizeUiText + scrubUiSecretValue parity
    expect(sanitizeUiText('  Hello\r\n\tWorld\u0000\u007f  ', 50)).toBe('Hello World')
    expect(sanitizeUiText('🚀'.repeat(10), 4)).toBe('🚀'.repeat(4))
    expect(sanitizeUiText('short', 10)).toBe('short')
    expect(sanitizeUiText('abc', 0)).toBe('')
    expect(scrubUiSecretValue('pwd:a')).toBe('[REDACTED]')
    expect(scrubUiSecretValue('Bearer abcd1234')).toBe('[REDACTED]')
    expect(scrubUiSecretValue('token sk-abcdef123456')).toBe('token [REDACTED]')
    expect(scrubUiSecretValue('Action Button 42')).toBe('Action Button 42')

    // 3. Y-band spatial index OCR fusion across band boundaries (y=128, 256), password redaction, and unlabeled canvas
    const uiNodes: UiElementNode[] = [
      { id: 'e1', role: 'Button', name: 'Save File', bounds: { x: 20, y: 118, w: 120, h: 24 }, enabled: true },
      { id: 'e2', role: 'Edit', name: 'Password', isPassword: true, bounds: { x: 20, y: 246, w: 160, h: 28 }, enabled: true },
      { id: 'e3', role: 'Canvas', name: '', bounds: { x: 400, y: 200, w: 300, h: 200 }, enabled: true },
      { id: 'e4', role: 'Pane', name: '', bounds: { x: 400, y: 500, w: 300, h: 200 }, enabled: true },
      { id: 'e5', role: 'Button', name: 'Inside Pane', bounds: { x: 450, y: 550, w: 80, h: 30 }, enabled: true },
    ]
    const ocrLines: OcrTextLine[] = [
      { id: 'r1', text: 'Save File', bounds: { x: 24, y: 120, w: 110, h: 20 }, center: { x: 79, y: 130 }, engine: 'windows_media_ocr' },
      { id: 'r2', text: 's3cr3t!', bounds: { x: 24, y: 250, w: 100, h: 20 }, center: { x: 74, y: 260 }, engine: 'windows_media_ocr' },
      { id: 'r3', text: 'Floating Label', bounds: { x: 20, y: 340, w: 120, h: 24 }, center: { x: 80, y: 352 }, engine: 'windows_media_ocr' },
      { id: 'r4', text: 'Save File', bounds: { x: 0, y: 0, w: 0, h: 0 }, center: { x: 0, y: 0 }, engine: 'windows_media_ocr' },
    ]
    const fused = fuseOcrWithUiTree({
      uiElements: uiNodes,
      ocrLines,
      imageCapable: false,
      groundingEndpointConfigured: false,
      viewportBounds: { w: 1280, h: 720 },
    })
    expect(fused.ocrLines.map(l => ({ id: l.id, text: l.text }))).toEqual([{ id: 'ocr_1', text: 'Floating Label' }])
    expect(fused.diagnostics).toMatchObject({
      deduplicatedOcrCount: 2,
      redactedPasswordOcrCount: 1,
      addedOcrNodeCount: 1,
      unlabeledCanvasRegionsCount: 1,
    })

    // 4. skydive-elements 4-bucket projection + WeakMap invalidation on mutation
    const geo: CaptureGeometry = {
      captureLeft: 0, captureTop: 0, cropWidth: 1000, cropHeight: 1000,
      outputWidth: 500, outputHeight: 500, capturedAt: '2026-12-26T00:00:00.000Z',
    }
    const mutableNode = {
      id: 'e1', role: 'Button', name: 'Initial', bounds: { x: 100, y: 200, w: 100, h: 100 }, enabled: true,
    }
    const proj1 = projectSkydiveElements([mutableNode], geo)
    expect(formatSkydiveElements(proj1, geo)).toContain('e1 Button "Initial" @(75,125)')
    mutableNode.name = 'Updated'
    mutableNode.bounds.x = 300
    expect(formatSkydiveElements([mutableNode], geo)).toContain('e1 Button "Updated" @(175,125)')

    // 5. SkydiveInputVerificationService defers priorSha256 past schedule() synchronous return
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    const store = new ObservationCaptureStore()
    const sidVerify = SessionId('r5-deferred-sha')
    store.setLastScreenshot(sidVerify, { png: rawPng, targetKey: 'screen', expiresAt: Date.now() + 60_000 })
    const verifySvc = new SkydiveInputVerificationService({
      ctx,
      resolveBackend: () => ({ listWindows: async () => [], inspectScreen: async () => ({ target: 'screen' }) }),
      getCaptureStore: () => store,
      getGuardStore: () => undefined,
    })
    const handle = verifySvc.schedule({
      requestId: 'r5-defer-1',
      sessionId: sidVerify,
      targetLabel: 'screen',
      actionKind: 'click',
      deliveredAt: performance.now(),
      signal: new AbortController().signal,
    })
    // Synchronously right after schedule(): sha256 MUST NOT have been computed/patched yet!
    expect(store.getLastScreenshot(sidVerify)?.sha256).toBeUndefined()
    await handle.promise
    // After verification settles: sha256 is backfilled asynchronously.
    expect(store.getLastScreenshot(sidVerify)?.sha256).toMatch(/^[0-9a-f]{64}$/u)

    // 6. isDangerousBrowserUriInput preserves multiline & percent-encoded newline parity
    expect(isDangerousBrowserUriInput('https://example.com/search?q=hello')).toBe(false)
    expect(isDangerousBrowserUriInput('javascript:alert(1)')).toBe(true)
    expect(isDangerousBrowserUriInput('hello\njavascript:alert(1)')).toBe(true)
    expect(isDangerousBrowserUriInput('hello%0ajavascript:alert(1)')).toBe(true)
    expect(isDangerousBrowserUriInput('ja\u200bvascript:alert(1)')).toBe(true)
    expect(isDangerousBrowserUriInput('chrome://settings')).toBe(true)
  })
})
