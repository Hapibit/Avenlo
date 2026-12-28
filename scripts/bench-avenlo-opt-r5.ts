/**
 * Opt Round 5 benchmark suite: Electron Desktop web-document & voice-cloud hot paths,
 * Pet SQLite runtime/work tick churn, Skydive decode/OCR-UIA fusion/projection/budgeting,
 * and Voice base64/PCM16/resampling audio hot paths.
 *
 * @module scripts/bench-avenlo-opt-r5
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { serveWebDocument } from '../apps/desktop/src/web-document.ts'
import { createCloudField } from '../apps/desktop/src/voice-cloud.ts'
import { PetStore } from '../packages/avenlo/pet/src/store.ts'
import { decodeSerializedDesktopScreenshot } from '../packages/avenlo/observation/src/backend-window-codec.ts'
import { budgetFrameDims } from '../packages/avenlo/observation/src/frame-budget.ts'
import { fuseOcrWithUiTree } from '../packages/avenlo/observation/src/ocr-fusion.ts'
import { formatSkydiveElements, projectSkydiveElements } from '../packages/avenlo/observation/src/skydive-elements.ts'
import type { CaptureGeometry, OcrTextLine, UiElementNode } from '../packages/avenlo/observation/src/types.ts'
import { hasMicSpeechEnergy } from '../packages/avenlo/voice/src/controller-helpers.ts'
import { floatChannelsToPcm16Le } from '../packages/avenlo/voice/src/edge-whale-tts.ts'
import type { MetricSummary } from './bench-avenlo-opt.ts'
import type { SummarizeMetricFn } from './bench-avenlo-opt-r4.ts'

async function loadVoicePureJsBase64Encoder(): Promise<(bytes: Uint8Array) => string> {
  const clientModUrl = pathToFileURL(
    resolve(dirname(fileURLToPath(import.meta.url)), '../packages/avenlo/voice/src/client/builtin-whale-voice.ts'),
  ).href
  const mod: unknown = await import(clientModUrl)
  if (
    typeof mod === 'object'
    && mod !== null
    && 'encodeBytesToBase64PureJs' in mod
    && typeof (mod as { readonly encodeBytesToBase64PureJs?: unknown }).encodeBytesToBase64PureJs === 'function'
  ) {
    return (mod as { readonly encodeBytesToBase64PureJs: (bytes: Uint8Array) => string }).encodeBytesToBase64PureJs
  }
  throw new Error('benchRound5: unable to load encodeBytesToBase64PureJs from voice client module')
}

function buildSyntheticPngBase64(width: number, height: number, payloadBytes: number): string {
  const buf = Buffer.alloc(Math.max(64, payloadBytes), 0x42)
  // Valid PNG signature + IHDR chunk (width, height, 8-bit RGB)
  buf[0] = 0x89
  buf[1] = 0x50
  buf[2] = 0x4e
  buf[3] = 0x47
  buf[4] = 0x0d
  buf[5] = 0x0a
  buf[6] = 0x1a
  buf[7] = 0x0a
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'ascii')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  buf[24] = 8
  buf[25] = 2
  return buf.toString('base64')
}

function buildObservationFixture(): {
  readonly base64Png: string
  readonly uiElements: readonly UiElementNode[]
  readonly ocrLines: readonly OcrTextLine[]
  readonly geometry: CaptureGeometry
} {
  const base64Png = buildSyntheticPngBase64(1920, 1080, 900 * 1024)
  const roles = ['Button', 'Edit', 'MenuItem', 'TabItem', 'ListItem', 'Hyperlink', 'Text', 'Pane'] as const
  const uiElements: UiElementNode[] = Array.from({ length: 300 }, (_, i) => {
    const col = i % 10
    const row = Math.floor(i / 10)
    return {
      id: `e${String(i + 1)}`,
      role: roles[i % roles.length] ?? 'Button',
      name: i % 5 === 0 ? `设置选项 ${String(i)} — Sync Profile` : `Action Button ${String(i)}`,
      bounds: { x: 20 + col * 185, y: 40 + row * 34, w: 160, h: 28 },
      enabled: true,
      isFocused: i === 12,
      depth: (i % 5) + 1,
    }
  })
  const ocrLines: OcrTextLine[] = Array.from({ length: 150 }, (_, i) => {
    const col = i % 8
    const row = Math.floor(i / 8)
    const overlapExisting = i % 3 === 0
    const bounds = {
      x: overlapExisting ? 22 + (i % 10) * 185 : 30 + col * 220,
      y: overlapExisting ? 42 + Math.floor(i / 10) * 34 : 50 + row * 50,
      w: 150,
      h: 24,
    }
    return {
      id: `raw_ocr_${String(i + 1)}`,
      text: overlapExisting ? `Action Button ${String(i)}` : `Canvas Metric Label ${String(i)} (${String(100 + i)}ms)`,
      bounds,
      center: { x: bounds.x + bounds.w / 2, y: bounds.y + bounds.h / 2 },
      confidence: 0.94,
      engine: 'windows_media_ocr',
    }
  })
  const geometry: CaptureGeometry = {
    captureLeft: 0,
    captureTop: 0,
    cropWidth: 1920,
    cropHeight: 1080,
    outputWidth: 1280,
    outputHeight: 720,
    capturedAt: '2026-12-26T00:00:00.000Z',
  }
  return { base64Png, uiElements, ocrLines, geometry }
}

async function benchWebDocument(workDir: string, summarize: SummarizeMetricFn): Promise<MetricSummary> {
  const webRoot = join(workDir, 'web-dist')
  await mkdir(webRoot, { recursive: true })
  const assetPath = join(webRoot, 'bundle-asset.bin')
  const assetBytes = Buffer.alloc(4 * 1024 * 1024, 0x5a)
  writeFileSync(assetPath, assetBytes)

  const runWebDocBatch = async (): Promise<void> => {
    for (let i = 0; i < 50; i += 1) {
      const headRes = await serveWebDocument(
        new Request('app://local/bundle-asset.bin', { method: 'HEAD' }),
        webRoot,
      )
      if (headRes.status !== 200 || headRes.headers.get('content-length') !== String(assetBytes.byteLength)) {
        throw new Error(`benchRound5: unexpected HEAD response ${String(headRes.status)}`)
      }
      const rangeRes = await serveWebDocument(
        new Request('app://local/bundle-asset.bin', {
          method: 'GET',
          headers: { range: 'bytes=0-4095' },
        }),
        webRoot,
      )
      const slice = await rangeRes.arrayBuffer()
      if (rangeRes.status !== 206 || slice.byteLength !== 4096) {
        throw new Error(`benchRound5: unexpected Range response ${String(rangeRes.status)}`)
      }
    }
  }
  await runWebDocBatch()
  const webDocTimes: number[] = []
  for (let r = 0; r < 10; r += 1) {
    const t0 = performance.now()
    await runWebDocBatch()
    webDocTimes.push(performance.now() - t0)
  }
  return summarize(
    'r5.desktop_web_doc_range_head_100x_ms',
    'ms',
    webDocTimes,
    '100x serveWebDocument (50 HEAD + 50 4 KiB Range GET) on a 4 MiB packaged desktop asset',
  )
}

function benchVoiceCloud(summarize: SummarizeMetricFn): MetricSummary {
  const drawCloud = createCloudField(128)
  const pixels = new Uint8ClampedArray(128 * 128 * 4)
  const runCloudBatch = (): number => {
    let checksum = 0
    for (let f = 0; f < 120; f += 1) {
      drawCloud(pixels, f * 0.045, 0.35 + 0.3 * Math.sin(f * 0.1))
      checksum += pixels[f * 4] ?? 0
    }
    return checksum
  }
  if (runCloudBatch() < 0) throw new Error('benchRound5: impossible cloud checksum')
  const cloudTimes: number[] = []
  for (let r = 0; r < 15; r += 1) {
    const t0 = performance.now()
    const sum = runCloudBatch()
    if (sum < 0) throw new Error('benchRound5: impossible cloud checksum')
    cloudTimes.push(performance.now() - t0)
  }
  return summarize(
    'r5.desktop_voice_cloud_120frames_ms',
    'ms',
    cloudTimes,
    '120 frames (4s @ 30fps) of createCloudField(128) pixel rendering for Skydive voice cloud',
  )
}

async function benchPetStore(workDir: string, summarize: SummarizeMetricFn): Promise<MetricSummary> {
  const petDir = join(workDir, 'pet-state')
  await mkdir(petDir, { recursive: true })
  const petDbPath = join(petDir, 'avenlo-core.sqlite')
  const petStore = await PetStore.open(petDbPath, { autoProvisionBuiltin: false })
  try {
    const runPetBatch = (): void => {
      for (let i = 0; i < 100; i += 1) {
        const sess = `bench-sess-${String(i % 4)}`
        petStore.setWork(sess, 'working', `Analyzing file ${String(i)}`)
        const view1 = petStore.view()
        if (view1.work.state !== 'working') throw new Error('benchRound5: expected working pet state')
        petStore.clearWork(sess)
        const view2 = petStore.view()
        if (view2.work.state === 'working') throw new Error('benchRound5: expected cleared pet work state')
      }
    }
    runPetBatch()
    const petTimes: number[] = []
    for (let r = 0; r < 10; r += 1) {
      const t0 = performance.now()
      runPetBatch()
      petTimes.push(performance.now() - t0)
    }
    return summarize(
      'r5.pet_store_runtime_work_200x_ms',
      'ms',
      petTimes,
      '200x PetStore.runtime() + setWork()/clearWork() ticks on SQLite-backed PetStore',
    )
  } finally {
    petStore.dispose()
  }
}

function benchObservation(summarize: SummarizeMetricFn): MetricSummary {
  const obs = buildObservationFixture()
  const runObsBatch = (): void => {
    for (let i = 0; i < 25; i += 1) {
      const frameElements = obs.uiElements.map(el => ({ ...el }))
      const decoded = decodeSerializedDesktopScreenshot(
        {
          available: true,
          images: [{ mimeType: 'image/png', dataBase64: obs.base64Png }],
          screenshotWidth: 1920,
          screenshotHeight: 1080,
          captureLeft: 0,
          captureTop: 0,
          cropWidth: 1920,
          cropHeight: 1080,
        },
        4096,
        'empty',
      )
      if (!decoded.ok || decoded.pngBytes.byteLength < 900 * 1024) {
        throw new Error('benchRound5: decodeSerializedDesktopScreenshot failed')
      }
      const fused = fuseOcrWithUiTree({
        uiElements: frameElements,
        ocrLines: obs.ocrLines,
        imageCapable: true,
        groundingEndpointConfigured: false,
        viewportBounds: { w: 1920, h: 1080 },
      })
      const projected = projectSkydiveElements(fused.fusedElements, obs.geometry)
      const formatted = formatSkydiveElements(projected, obs.geometry)
      const dims = budgetFrameDims(3840, 2160)
      if (formatted === undefined || dims.width <= 0) {
        throw new Error('benchRound5: skydive element projection/budget failed')
      }
    }
  }
  runObsBatch()
  const obsTimes: number[] = []
  for (let r = 0; r < 10; r += 1) {
    const t0 = performance.now()
    runObsBatch()
    obsTimes.push(performance.now() - t0)
  }
  return summarize(
    'r5.observation_decode_fuse_project_25x_ms',
    'ms',
    obsTimes,
    '25x decodeSerializedDesktopScreenshot (900 KiB PNG) + fuseOcrWithUiTree (300 UIA x 150 OCR) + project/format + budgetFrameDims',
  )
}

async function benchVoiceAudio(summarize: SummarizeMetricFn): Promise<MetricSummary> {
  const encodeBytesToBase64PureJs = await loadVoicePureJsBase64Encoder()
  const pttView = new Uint8Array(1_920_000)
  for (let i = 0; i < pttView.length; i += 1) pttView[i] = (i * 31) & 0xff

  const sampleCount48k = 48_000 * 5
  const chLeft = new Float32Array(sampleCount48k)
  const chRight = new Float32Array(sampleCount48k)
  for (let i = 0; i < sampleCount48k; i += 1) {
    const v = Math.sin(i * 0.03) * 0.45
    chLeft[i] = v
    chRight[i] = v * 0.9
  }
  const micFrame = Buffer.alloc(1920)
  for (let i = 0; i < 960; i += 1) {
    micFrame.writeInt16LE(Math.round(Math.sin(i * 0.15) * 4000), i * 2)
  }

  const runVoiceBatch = (): void => {
    for (let i = 0; i < 3; i += 1) {
      const b64 = encodeBytesToBase64PureJs(pttView)
      if (b64.length < 2_500_000) throw new Error('benchRound5: unexpected base64 length')
    }
    for (let i = 0; i < 5; i += 1) {
      const pcm = floatChannelsToPcm16Le([chLeft, chRight], sampleCount48k, 48_000, 24_000)
      if (pcm.byteLength !== 24_000 * 5 * 2) throw new Error('benchRound5: unexpected PCM length')
    }
    let energyCount = 0
    for (let i = 0; i < 2_000; i += 1) {
      if (hasMicSpeechEnergy(micFrame)) energyCount += 1
    }
    if (energyCount !== 2_000) throw new Error('benchRound5: expected active mic energy')
  }
  runVoiceBatch()
  const voiceTimes: number[] = []
  for (let r = 0; r < 10; r += 1) {
    const t0 = performance.now()
    runVoiceBatch()
    voiceTimes.push(performance.now() - t0)
  }
  return summarize(
    'r5.voice_base64_and_pcm_resample_ms',
    'ms',
    voiceTimes,
    '3x encodeBytesToBase64PureJs (sandboxed-renderer 1.92 MiB) + 5x floatChannelsToPcm16Le (stereo 48kHz 5s->24kHz) + 2,000x hasMicSpeechEnergy',
  )
}

/**
 * Execute all 5 Opt Round 5 benchmarks covering Desktop web-document & voice-cloud,
 * Pet SQLite runtime/work ticks, Skydive observation decode/fusion/projection/budgeting,
 * and Voice base64/PCM16/resampling hot paths.
 * @param summarize - Shared median/p95/mean summary builder.
 * @returns Measured Opt Round 5 metric summaries.
 */
export async function benchRound5(summarize: SummarizeMetricFn): Promise<MetricSummary[]> {
  const workDir = mkdtempSync(join(tmpdir(), 'dsh-bench-r5-'))
  try {
    return [
      await benchWebDocument(workDir, summarize),
      benchVoiceCloud(summarize),
      await benchPetStore(workDir, summarize),
      benchObservation(summarize),
      await benchVoiceAudio(summarize),
    ]
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}
