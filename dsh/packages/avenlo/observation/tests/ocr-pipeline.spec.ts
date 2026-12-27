import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createDualLayerOcrService,
  DualLayerOcrService,
  resolveLocalOcrWorkerScript,
  resolvePaddleOcrDirectories,
  sendIpcRequestFrame,
} from '../src/ocr-pipeline.ts'
import {
  fuseOcrWithUiTree,
  TEXT_ONLY_UIA_OCR_BOUNDARY_GUIDANCE,
  TEXT_ONLY_UIA_OCR_BOUNDARY_NOTICE,
} from '../src/ocr-fusion.ts'
import type { OcrTextLine, UiElementNode } from '../src/types.ts'

// Minimal valid 1x1 transparent PNG bytes in RAM (zero disk writes).
const MINIMAL_VALID_PNG = Uint8Array.from([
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

const OCR_PACKAGES_WITHOUT_MUPDF: Readonly<Record<string, string>> = {
  'ppu-paddle-ocr': '6.4.0',
  'onnxruntime-node': '1.31.1',
  'onnxruntime-common': '1.31.1',
  'ppu-ocv': '4.0.0',
  '@napi-rs/canvas': '1.0.6',
  '@techstark/opencv-js': '5.0.0-release.1',
}

async function createMockOcrRuntimeWithoutMupdf(runtimeDir: string): Promise<void> {
  for (const [name, version] of Object.entries(OCR_PACKAGES_WITHOUT_MUPDF)) {
    const pkgDir = join(runtimeDir, 'node_modules', name)
    await mkdir(pkgDir, { recursive: true })
    await writeFile(
      join(pkgDir, 'package.json'),
      JSON.stringify({ name, version, type: 'module', main: './index.js' }),
      'utf8',
    )
    const entryJs = name === 'ppu-paddle-ocr'
      ? 'export class PaddleOcrService { async initialize() {} async recognize() { return { text: "", lines: [] } } async destroy() {} }'
      : 'export default {}'
    await writeFile(join(pkgDir, 'index.js'), entryJs, 'utf8')
  }
}

function makeUiNode(overrides: Partial<UiElementNode> & { readonly id: string; readonly name: string }): UiElementNode {
  const bounds = overrides.bounds ?? { x: 100, y: 100, w: 120, h: 36 }
  return {
    role: 'button',
    bounds,
    center: overrides.center ?? { x: bounds.x + Math.floor(bounds.w / 2), y: bounds.y + Math.floor(bounds.h / 2) },
    enabled: true,
    ...overrides,
  }
}

function makeOcrLine(overrides: Partial<OcrTextLine> & { readonly id: string; readonly text: string }): OcrTextLine {
  const bounds = overrides.bounds ?? { x: 300, y: 200, w: 100, h: 24 }
  return {
    bounds,
    center: overrides.center ?? { x: bounds.x + Math.floor(bounds.w / 2), y: bounds.y + Math.floor(bounds.h / 2) },
    engine: 'windows_media_ocr',
    ...overrides,
  }
}

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

describe('DualLayerOcrService & RAM-only OCR pipeline (M2b)', () => {
  it('uses Layer 1 Windows.Media.Ocr when available and skips Layer 2', async () => {
    const layer2Spy = vi.fn()
    const service = createDualLayerOcrService({
      platform: 'win32',
      layer1Recognize: async () => ({
        ok: true,
        fullText: '提交审批\n取消',
        lines: [
          { text: '提交审批', bounds: { x: 12, y: 20, w: 80, h: 24 } },
          { text: '取消', x: 120, y: 20, w: 48, h: 24 },
        ],
      }),
      layer2Recognize: async () => {
        layer2Spy()
        return { ok: true, fullText: 'fallback', lines: [] }
      },
    })
    cleanups.push(() => { service.dispose() })

    const res = await service.recognizePng(MINIMAL_VALID_PNG, new AbortController().signal)
    expect(res.ok).toBe(true)
    if (!res.ok) throw new Error('expected ok OCR result')
    expect(res.engine).toBe('windows_media_ocr')
    expect(res.fullText).toBe('提交审批\n取消')
    expect(res.lines).toEqual([
      {
        id: 'ocr_1',
        text: '提交审批',
        bounds: { x: 12, y: 20, w: 80, h: 24 },
        center: { x: 52, y: 32 },
        engine: 'windows_media_ocr',
      },
      {
        id: 'ocr_2',
        text: '取消',
        bounds: { x: 120, y: 20, w: 48, h: 24 },
        center: { x: 144, y: 32 },
        engine: 'windows_media_ocr',
      },
    ])
    expect(layer2Spy).not.toHaveBeenCalled()
  })

  it('falls back cleanly from Layer 1 Windows.Media.Ocr to Layer 2 PaddleOCR v5 ONNX', async () => {
    const service = new DualLayerOcrService({
      platform: 'win32',
      layer1Recognize: async () => ({ ok: false, reason: 'winrt_ocr_unavailable' }),
      layer2Recognize: async () => ({
        ok: true,
        fullText: '第3季度财务报表',
        lines: [
          { text: '第3季度财务报表', bounds: { x: 40, y: 60, w: 200, h: 28 }, confidence: 0.98 },
        ],
      }),
    })
    cleanups.push(() => { service.dispose() })

    const res = await service.recognizePng(MINIMAL_VALID_PNG, new AbortController().signal)
    expect(res.ok).toBe(true)
    if (!res.ok) throw new Error('expected ok OCR result')
    expect(res.engine).toBe('paddle_ocr_v5_onnx')
    expect(res.lines).toHaveLength(1)
    expect(res.lines[0]).toMatchObject({
      id: 'ocr_1',
      text: '第3季度财务报表',
      bounds: { x: 40, y: 60, w: 200, h: 28 },
      center: { x: 140, y: 74 },
      confidence: 0.98,
      engine: 'paddle_ocr_v5_onnx',
    })
  })

  it('prefers PaddleOCR v5 when primaryEngine is paddle_ocr_v5_onnx and collapses WinRT Han spaces on fallback', async () => {
    const winRtSpy = vi.fn(async () => ({
      ok: true,
      fullText: '微 信 搜 索',
      lines: [{ text: '微 信 搜 索', bounds: { x: 10, y: 10, w: 80, h: 20 } }],
    }))
    let paddleOk = true
    const service = createDualLayerOcrService({
      platform: 'win32',
      primaryEngine: 'paddle_ocr_v5_onnx',
      layer1Recognize: winRtSpy,
      layer2Recognize: async () => (paddleOk
        ? { ok: true, fullText: '古文杰', lines: [{ text: '古文杰', bounds: { x: 20, y: 30, w: 60, h: 20 }, confidence: 0.96 }] }
        : { ok: false, reason: 'ocr_runtime_missing' }),
    })
    cleanups.push(() => { service.dispose() })

    const primary = await service.recognizePng(MINIMAL_VALID_PNG, new AbortController().signal)
    expect(primary.ok).toBe(true)
    if (!primary.ok) throw new Error('expected ok primary OCR result')
    expect(primary.engine).toBe('paddle_ocr_v5_onnx')
    expect(winRtSpy).not.toHaveBeenCalled()

    paddleOk = false
    const fallback = await service.recognizePng(MINIMAL_VALID_PNG, new AbortController().signal)
    expect(fallback.ok).toBe(true)
    if (!fallback.ok) throw new Error('expected ok fallback OCR result')
    expect(fallback.engine).toBe('windows_media_ocr')
    expect(fallback.fullText).toBe('微信搜索')
    expect(fallback.lines[0]?.text).toBe('微信搜索')
  })

  it('treats child.send() returning false under IPC backpressure as ok and surfaces callback errors', async () => {
    const errors: number[] = []
    let cbRef: ((err: Error | null) => void) | undefined
    const status = sendIpcRequestFrame({
      connected: true,
      send: (_msg: unknown, cb?: (err: Error | null) => void) => {
        cbRef = cb
        return false
      },
    } as Pick<ChildProcess, 'connected' | 'send'>, { id: 'p-1' }, () => { errors.push(1) })
    expect(status).toBe('ok')
    cbRef?.(null)
    expect(errors).toEqual([])
    cbRef?.(new Error('EPIPE'))
    expect(errors).toEqual([1])
  })

  it('degrades gracefully with ocr_runtime_missing when AVENLO_BUNDLED_OCR_DIR is absent and writes zero temp files', async () => {
    const isolatedTmp = await mkdtemp(join(tmpdir(), 'avenlo-ocr-isolated-tmp-'))
    cleanups.push(async () => rm(isolatedTmp, { recursive: true, force: true }))
    vi.stubEnv('AVENLO_BUNDLED_OCR_DIR', '')
    vi.stubEnv('TEMP', isolatedTmp)
    vi.stubEnv('TMP', isolatedTmp)
    vi.stubEnv('TMPDIR', isolatedTmp)

    const service = createDualLayerOcrService({
      platform: 'linux',
      bundledOcrDir: join(isolatedTmp, 'avenlo-nonexistent-ocr-bundle'),
    })
    cleanups.push(() => { service.dispose() })

    expect(resolvePaddleOcrDirectories({ bundledOcrDir: join(isolatedTmp, 'avenlo-nonexistent-ocr-bundle') })).toBeUndefined()

    const res = await service.recognizePng(MINIMAL_VALID_PNG, new AbortController().signal)
    expect(res.ok).toBe(false)
    if (res.ok) throw new Error('expected failed OCR result')
    expect(res.reason).toBe('ocr_runtime_missing')
    expect(res.fullText).toBe('')
    expect(res.lines).toEqual([])

    expect(await readdir(isolatedTmp)).toEqual([])
  })

  it('rejects invalid PNG payloads without invoking OCR subprocesses', async () => {
    const layer1Spy = vi.fn()
    const service = createDualLayerOcrService({
      platform: 'win32',
      layer1Recognize: async () => {
        layer1Spy()
        return { ok: true, lines: [] }
      },
    })
    cleanups.push(() => { service.dispose() })

    const res = await service.recognizePng(new Uint8Array([1, 2, 3, 4]), new AbortController().signal)
    expect(res.ok).toBe(false)
    if (res.ok) throw new Error('expected invalid_png OCR failure')
    expect(res.reason).toBe('invalid_png')
    expect(layer1Spy).not.toHaveBeenCalled()
  })

  it('propagates AbortSignal immediately without falling back to Layer 2', async () => {
    const ctrl = new AbortController()
    const layer2Spy = vi.fn()
    const service = createDualLayerOcrService({
      platform: 'win32',
      layer1Recognize: async (_bytes, signal) => {
        ctrl.abort(new Error('user cancelled'))
        if (signal.aborted) throw signal.reason
        return { ok: false }
      },
      layer2Recognize: async () => {
        layer2Spy()
        return { ok: true, lines: [] }
      },
    })
    cleanups.push(() => { service.dispose() })

    await expect(service.recognizePng(MINIMAL_VALID_PNG, ctrl.signal)).rejects.toMatchObject({
      name: 'ObservationError',
      code: 'ABORTED',
    })
    expect(layer2Spy).not.toHaveBeenCalled()
  })

  it('local-pdf-ocr.mjs --persistent recognize_png skips mupdf check, runs RAM-only over NDJSON, and returns ocr_runtime_missing cleanly', async () => {
    const workerScript = resolveLocalOcrWorkerScript()
    expect(existsSync(workerScript)).toBe(true)

    const bundleRoot = await mkdtemp(join(tmpdir(), 'avenlo-m2b-ocr-bundle-'))
    cleanups.push(async () => rm(bundleRoot, { recursive: true, force: true }))
    const runtimeDir = join(bundleRoot, 'runtime')
    const modelDir = join(bundleRoot, 'models')
    await createMockOcrRuntimeWithoutMupdf(runtimeDir)
    await mkdir(modelDir, { recursive: true })

    const child = spawn(process.execPath, [workerScript, '--persistent', '--ndjson'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    cleanups.push(() => {
      try {
        child.kill('SIGKILL')
      } catch (_alreadyExited) {
        // Already exited.
      }
    })

    const responses: Array<Record<string, unknown>> = []
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
    const waitForId = (targetId: string): Promise<Record<string, unknown>> =>
      new Promise((resolveReply, rejectReply) => {
        const existing = responses.find(item => item.id === targetId)
        if (existing !== undefined) {
          resolveReply(existing)
          return
        }
        const timer = setTimeout(() => {
          rejectReply(new Error(`Timed out waiting for NDJSON reply id=${targetId}`))
        }, 8_000)
        const onLine = (raw: string): void => {
          const trimmed = raw.trim()
          if (trimmed.length === 0) return
          const parsed = JSON.parse(trimmed) as Record<string, unknown>
          responses.push(parsed)
          if (parsed.id === targetId) {
            clearTimeout(timer)
            rl.off('line', onLine)
            resolveReply(parsed)
          }
        }
        rl.on('line', onLine)
      })

    const pngBase64 = Buffer.from(MINIMAL_VALID_PNG).toString('base64')

    // 1. Missing AVENLO_BUNDLED_OCR_DIR and omitted directories -> structured ocr_runtime_missing
    const wait1 = waitForId('req-missing')
    child.stdin.write(`${JSON.stringify({ id: 'req-missing', op: 'recognize_png', pngBase64 })}\n`)
    const reply1 = await wait1
    expect(reply1).toMatchObject({ id: 'req-missing', ok: false, reason: 'ocr_runtime_missing' })

    // 2. Runtime WITHOUT mupdf skips mupdf verification in recognize_png and reaches model check (fails on ppocrv5_det.onnx, NOT mupdf!)
    const wait2 = waitForId('req-no-mupdf')
    child.stdin.write(`${JSON.stringify({
      id: 'req-no-mupdf',
      op: 'recognize_png',
      pngBase64,
      runtimeDirectory: runtimeDir,
      modelDirectory: modelDir,
    })}\n`)
    const reply2 = await wait2
    expect(reply2.ok).toBe(false)
    expect(reply2.reason).toBe('ocr_runtime_missing')
    const failureMsg = typeof reply2.failure === 'string' ? reply2.failure : ''
    expect(failureMsg).not.toContain('mupdf')
    expect(failureMsg).toContain('ppocrv5_')

    // 3. Shutdown cleanly exits 0
    const exitCode = await new Promise<number | null>((resolveExit) => {
      child.once('close', (code) => { resolveExit(code) })
      child.stdin.write(`${JSON.stringify({ op: 'shutdown' })}\n`)
      child.stdin.end()
    })
    expect(exitCode).toBe(0)
  })

  it('streams DualLayerOcrService Layer 2 via local-pdf-ocr.mjs NDJSON worker without disk spill', async () => {
    const bundleRoot = await mkdtemp(join(tmpdir(), 'avenlo-m2b-live-bundle-'))
    const isolatedTmp = await mkdtemp(join(tmpdir(), 'avenlo-ocr-isolated-tmp-'))
    cleanups.push(async () => rm(bundleRoot, { recursive: true, force: true }))
    cleanups.push(async () => rm(isolatedTmp, { recursive: true, force: true }))
    await createMockOcrRuntimeWithoutMupdf(join(bundleRoot, 'runtime'))
    await mkdir(join(bundleRoot, 'models'), { recursive: true })
    vi.stubEnv('TEMP', isolatedTmp)
    vi.stubEnv('TMP', isolatedTmp)
    vi.stubEnv('TMPDIR', isolatedTmp)

    const service = createDualLayerOcrService({
      platform: 'linux',
      bundledOcrDir: bundleRoot,
    })
    cleanups.push(() => { service.dispose() })

    const res = await service.recognizePng(MINIMAL_VALID_PNG, new AbortController().signal)
    expect(res.ok).toBe(false)
    if (res.ok) throw new Error('expected ocr_runtime_missing failure')
    expect(res.reason).toBe('ocr_runtime_missing')

    expect(await readdir(isolatedTmp)).toEqual([])
  })

  it.skipIf(process.platform !== 'win32')('runs live warm RAM-only Windows.Media.Ocr helper on win32', async () => {
    // Generate a crisp high-contrast PNG purely in RAM (stdout base64) via .NET System.Drawing
    const psGenPng = [
      'Add-Type -AssemblyName System.Drawing',
      '$bmp = New-Object System.Drawing.Bitmap 420, 120',
      '$g = [System.Drawing.Graphics]::FromImage($bmp)',
      '$g.Clear([System.Drawing.Color]::White)',
      '$font = New-Object System.Drawing.Font("Microsoft YaHei", 22, [System.Drawing.FontStyle]::Bold)',
      '$g.DrawString("Confirm Report 2026", $font, [System.Drawing.Brushes]::Black, 20, 35)',
      '$ms = New-Object System.IO.MemoryStream',
      '$bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)',
      '[Convert]::ToBase64String($ms.ToArray())',
      '$g.Dispose(); $bmp.Dispose(); $ms.Dispose()',
    ].join('; ')

    const pngBytes = await new Promise<Uint8Array>((resolvePng, rejectPng) => {
      const child = spawn('powershell.exe', ['-NoProfile', '-Command', psGenPng], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
      let out = ''
      let err = ''
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => { out += chunk })
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk: string) => { err += chunk })
      child.once('error', rejectPng)
      child.once('close', (code) => {
        if (code !== 0) rejectPng(new Error(`PNG generator exited ${String(code)}: ${err}`))
        else resolvePng(Uint8Array.from(Buffer.from(out.trim(), 'base64')))
      })
    })

    const service = createDualLayerOcrService({
      platform: 'win32',
      layer2Recognize: async () => ({ ok: false, reason: 'ocr_runtime_missing' }),
    })
    cleanups.push(() => { service.dispose() })

    // Cold call warms the persistent WinRT helper; assert Windows.Media.Ocr succeeds unconditionally on win32.
    const cold = await service.recognizePng(pngBytes, new AbortController().signal)
    expect(cold.ok).toBe(true)
    if (!cold.ok) throw new Error('expected ok cold OCR result')
    expect(cold.engine).toBe('windows_media_ocr')
    expect(cold.fullText).toContain('Confirm')
    expect(cold.lines.length).toBeGreaterThan(0)
    const warm = await service.recognizePng(pngBytes, new AbortController().signal)
    expect(warm.ok).toBe(true)
    if (!warm.ok) throw new Error('expected ok warm OCR result')
    expect(warm.engine).toBe('windows_media_ocr')
    expect(warm.lines.length).toBeGreaterThan(0)
    expect(warm.elapsedMs).toBeLessThan(40)
  }, 20_000)

  it('exercises PersistentWinRtOcrWorker, PersistentPaddlePngWorker (ok + corrupt PNG), advanced IPC bytes, and hibernate()', async () => {
    const bundleRoot = await mkdtemp(join(tmpdir(), 'avenlo-m2b-persistent-'))
    cleanups.push(async () => rm(bundleRoot, { recursive: true, force: true }))
    await createMockOcrRuntimeWithoutMupdf(join(bundleRoot, 'runtime'))
    await mkdir(join(bundleRoot, 'models'), { recursive: true })
    await writeFile(join(bundleRoot, 'models', 'ppocrv5_det.onnx'), 'det', 'utf8')
    await writeFile(join(bundleRoot, 'models', 'ppocrv5_rec.onnx'), 'rec', 'utf8')
    await writeFile(join(bundleRoot, 'models', 'ppocrv5_dict.txt'), 'a\nb\n', 'utf8')

    interface SpawnedFakeProc {
      readonly stdinChunks: string[]
      readonly killSpy: ReturnType<typeof vi.fn>
      readonly proc: ChildProcess
    }
    const winRtProcs: SpawnedFakeProc[] = []
    const paddleProcs: SpawnedFakeProc[] = []
    let winRtReady = true

    const makeFakeSpawner = (bucket: SpawnedFakeProc[], onLine: (msg: Record<string, unknown>, stdout: PassThrough) => void) => (
      () => {
        const stdin = new PassThrough()
        const stdout = new PassThrough()
        const stderr = new PassThrough()
        const emitter = new EventEmitter()
        const stdinChunks: string[] = []
        let lineBuf = ''
        const killSpy = vi.fn(() => {
          queueMicrotask(() => { emitter.emit('exit', 0, null) })
          return true
        })
        const proc: ChildProcess = Object.assign(emitter, {
          stdin,
          stdout,
          stderr,
          stdio: [stdin, stdout, stderr, null, null] as [PassThrough, PassThrough, PassThrough, null, null],
          pid: 51_000 + bucket.length,
          exitCode: null,
          signalCode: null,
          killed: false,
          connected: false,
          channel: null,
          spawnfile: 'node',
          spawnargs: [],
          kill: killSpy,
          send: () => false,
          disconnect: () => {},
          unref: () => proc,
          ref: () => proc,
          [Symbol.dispose]: () => {},
        })
        stdin.on('data', (chunk: Buffer | string) => {
          const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
          stdinChunks.push(text)
          lineBuf += text
          const lines = lineBuf.split('\n')
          lineBuf = lines.pop() ?? ''
          for (const raw of lines) {
            if (raw.trim().length === 0) continue
            onLine(JSON.parse(raw) as Record<string, unknown>, stdout)
          }
        })
        bucket.push({ stdinChunks, killSpy, proc })
        queueMicrotask(() => {
          stdout.write(winRtReady ? '{"ready":true}\n' : '{"ready":false,"reason":"winrt_ocr_unavailable"}\n')
        })
        return proc
      }
    )

    const svc = createDualLayerOcrService({
      platform: 'win32',
      bundledOcrDir: bundleRoot,
      spawnWinRtWorker: makeFakeSpawner(winRtProcs, (req, stdout) => {
        if (req.op === 'recognize') {
          stdout.write(`${JSON.stringify({
            id: req.id,
            ok: true,
            fullText: '审批确认 Confirm',
            lines: [{ text: '审批确认 Confirm', x: 10, y: 20, w: 120, h: 24 }],
          })}\n`)
        }
      }),
      spawnPaddleWorker: makeFakeSpawner(paddleProcs, (req, stdout) => {
        if (req.op === 'recognize_png') {
          stdout.write(`${JSON.stringify({
            id: req.id,
            ok: true,
            fullText: 'Paddle 识别成功',
            lines: [{ text: 'Paddle 识别成功', x: 30, y: 40, w: 100, h: 20 }],
          })}\n`)
        }
      }),
    })
    cleanups.push(() => { svc.dispose() })

    // Corrupt PNG bytes rejected before spawning either worker.
    const corrupt = await svc.recognizePng(Uint8Array.from([0x01, 0x02, 0x03]), new AbortController().signal)
    expect(corrupt).toMatchObject({ ok: false, reason: 'invalid_png' })
    expect(winRtProcs).toHaveLength(0)
    expect(paddleProcs).toHaveLength(0)

    // Layer 1 warm WinRT persistent worker succeeds.
    const winRtHit = await svc.recognizePng(MINIMAL_VALID_PNG, new AbortController().signal)
    expect(winRtHit).toMatchObject({
      ok: true,
      engine: 'windows_media_ocr',
      fullText: '审批确认 Confirm',
    })
    expect(winRtHit.lines[0]?.center).toEqual({ x: 70, y: 32 })

    // hibernate() emits graceful shutdown command to idle workers while preserving service usability.
    svc.hibernate()
    expect(winRtProcs[0]?.stdinChunks.join('')).toContain('"op":"shutdown"')

    // Simulate WinRT unavailable -> falls back to Layer 2 PersistentPaddlePngWorker with ok: true!
    winRtReady = false
    const paddleHit = await svc.recognizePng(MINIMAL_VALID_PNG, new AbortController().signal)
    expect(paddleHit).toMatchObject({
      ok: true,
      engine: 'paddle_ocr_v5_onnx',
      fullText: 'Paddle 识别成功',
    })
    expect(paddleHit.lines[0]?.center).toEqual({ x: 80, y: 50 })

    // Real local-pdf-ocr.mjs --persistent IPC binary channel (`serialization: 'advanced'`) handles Uint8Array bytes + clean shutdown!
    const scriptPath = resolveLocalOcrWorkerScript()
    const ipcChild = spawn(process.execPath, [scriptPath, '--persistent'], {
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      serialization: 'advanced',
    })
    cleanups.push(() => {
      if (ipcChild.exitCode === null && !ipcChild.killed) {
        ipcChild.kill()
      }
    })
    const sendIpcRecognize = (msg: { readonly id: string; readonly [k: string]: unknown }): Promise<Record<string, unknown>> => (
      new Promise<Record<string, unknown>>((resolveIpc, rejectIpc) => {
        const expectedId = msg.id
        const timer = setTimeout(() => { rejectIpc(new Error(`IPC recognize_png (${expectedId}) timed out`)) }, 15_000)
        const onMessage = (reply: unknown): void => {
          if (typeof reply === 'object' && reply !== null && Reflect.get(reply, 'id') === expectedId) {
            clearTimeout(timer)
            ipcChild.off('message', onMessage)
            resolveIpc(reply as Record<string, unknown>)
          }
        }
        ipcChild.on('message', onMessage)
        ipcChild.send(msg)
      })
    )
    const invalidReply = await sendIpcRecognize({
      id: 'ipc-png-invalid',
      op: 'recognize_png',
      bytes: Uint8Array.from([0x01, 0x02, 0x03]),
      runtimeDirectory: join(bundleRoot, 'runtime'),
      modelDirectory: join(bundleRoot, 'models'),
    })
    expect(invalidReply).toMatchObject({ id: 'ipc-png-invalid', ok: false, reason: 'invalid_png' })

    const bundledOcrDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../apps/desktop/.desktop-build/targets/win-x64/runtime/ocr')
    if (
      process.platform === 'win32'
      && existsSync(join(bundledOcrDir, 'runtime', 'node_modules'))
      && existsSync(join(bundledOcrDir, 'models'))
    ) {
      const textPng = await new Promise<Uint8Array>((resolvePng, rejectPng) => {
        const ps = [
          'Add-Type -AssemblyName System.Drawing',
          '$bmp = New-Object System.Drawing.Bitmap 360, 100',
          '$g = [System.Drawing.Graphics]::FromImage($bmp)',
          '$g.Clear([System.Drawing.Color]::White)',
          '$font = New-Object System.Drawing.Font("Microsoft YaHei", 22, [System.Drawing.FontStyle]::Bold)',
          '$g.DrawString("Confirm Batch", $font, [System.Drawing.Brushes]::Black, 20, 30)',
          '$ms = New-Object System.IO.MemoryStream',
          '$bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)',
          '[Convert]::ToBase64String($ms.ToArray())',
          '$g.Dispose(); $bmp.Dispose(); $ms.Dispose()',
        ].join('; ')
        const gen = spawn('powershell.exe', ['-NoProfile', '-Command', ps], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
        let out = ''
        let err = ''
        gen.stdout.setEncoding('utf8')
        gen.stdout.on('data', (c: string) => { out += c })
        gen.stderr.setEncoding('utf8')
        gen.stderr.on('data', (c: string) => { err += c })
        gen.once('error', rejectPng)
        gen.once('close', (code) => {
          if (code === 0) {
            resolvePng(Uint8Array.from(Buffer.from(out.trim(), 'base64')))
          } else {
            rejectPng(new Error(err))
          }
        })
      })
      const okReply = await sendIpcRecognize({
        id: 'ipc-png-ok',
        op: 'recognize_png',
        bytes: textPng,
        runtimeDirectory: join(bundledOcrDir, 'runtime'),
        modelDirectory: join(bundledOcrDir, 'models'),
      })
      expect(okReply.id).toBe('ipc-png-ok')
      expect(okReply.ok).toBe(true)
      expect(typeof okReply.fullText === 'string' ? okReply.fullText : '').toContain('Confirm')
      expect(Array.isArray(okReply.lines) && okReply.lines.length > 0).toBe(true)
    }

    const exitPromise = new Promise<number | null>((resolveClose) => {
      ipcChild.once('close', (code) => { resolveClose(code) })
    })
    ipcChild.send({ op: 'shutdown' })
    expect(await exitPromise).toBe(0)
  }, 25_000)
})

describe('fuseOcrWithUiTree & text_only_uia_ocr_boundary (M2b)', () => {
  it('deduplicates OCR lines covered by UIA controls, preserves container OCR labels, and assigns ocr_<n> IDs', () => {
    const uiElements: UiElementNode[] = [
      makeUiNode({
        id: 'e1',
        role: 'button',
        name: '提交审批',
        bounds: { x: 100, y: 100, w: 120, h: 40 },
      }),
      makeUiNode({
        id: 'e2',
        role: 'pane',
        name: '',
        bounds: { x: 50, y: 200, w: 500, h: 300 },
      }),
      makeUiNode({
        id: 'e3',
        role: 'edit',
        name: '密码',
        isPassword: true,
        bounds: { x: 100, y: 360, w: 200, h: 32 },
      }),
    ]

    const ocrLines: OcrTextLine[] = [
      // Covered by e1 button (both bounds + text match) -> deduplicated
      makeOcrLine({
        id: 'raw_1',
        text: '提交审批',
        bounds: { x: 110, y: 106, w: 96, h: 24 },
      }),
      // Inside password field e3 -> MUST be redacted
      makeOcrLine({
        id: 'raw_2',
        text: 'MySecretPass123',
        bounds: { x: 108, y: 364, w: 140, h: 22 },
      }),
      // Inside unlabeled pane e2 -> preserved as synthetic clickable ocr_1
      makeOcrLine({
        id: 'raw_3',
        text: '第3季度财务报表',
        bounds: { x: 80, y: 240, w: 180, h: 26 },
        confidence: 0.96,
      }),
      // Outside UIA elements -> preserved as synthetic clickable ocr_2
      makeOcrLine({
        id: 'raw_4',
        text: '导出 Excel',
        bounds: { x: 600, y: 120, w: 90, h: 24 },
      }),
    ]

    const result = fuseOcrWithUiTree({
      uiElements,
      ocrLines,
      imageCapable: false,
      groundingEndpointConfigured: false,
    })

    expect(result.ocrLines.map(l => ({ id: l.id, text: l.text }))).toEqual([
      { id: 'ocr_1', text: '第3季度财务报表' },
      { id: 'ocr_2', text: '导出 Excel' },
    ])
    expect(result.syntheticNodes).toHaveLength(2)
    expect(result.syntheticNodes[0]).toMatchObject({
      id: 'ocr_1',
      role: 'text',
      name: '第3季度财务报表',
      enabled: true,
      source: 'ocr',
    })
    expect(result.fusedElements).toHaveLength(5)
    expect(result.diagnostics).toMatchObject({
      uiaElementCount: 3,
      rawOcrLineCount: 4,
      deduplicatedOcrCount: 1,
      redactedPasswordOcrCount: 1,
      addedOcrNodeCount: 2,
      fusedElementCount: 5,
    })
    expect(JSON.stringify(result)).not.toContain('MySecretPass123')
  })

  it('emits text_only_uia_ocr_boundary when !imageCapable && !groundingEndpointConfigured encounters sparse UIA + unlabeled canvas', () => {
    const sparseCanvasUi: UiElementNode[] = [
      makeUiNode({
        id: 'e1',
        role: 'canvas',
        name: '',
        bounds: { x: 0, y: 0, w: 800, h: 600 },
      }),
    ]

    const textOnlyResult = fuseOcrWithUiTree({
      uiElements: sparseCanvasUi,
      ocrLines: [],
      imageCapable: false,
      groundingEndpointConfigured: false,
      viewportBounds: { w: 1280, h: 720 },
    })

    expect(textOnlyResult.capabilityNotice).toBe(TEXT_ONLY_UIA_OCR_BOUNDARY_NOTICE)
    expect(textOnlyResult.capabilityGuidance).toBe(TEXT_ONLY_UIA_OCR_BOUNDARY_GUIDANCE)
    expect(textOnlyResult.diagnostics.unlabeledCanvasRegionsCount).toBe(1)
    expect(textOnlyResult.diagnostics.sparseUiDetected).toBe(true)

    // Suppressed when model is image-capable
    const visionResult = fuseOcrWithUiTree({
      uiElements: sparseCanvasUi,
      ocrLines: [],
      imageCapable: true,
      groundingEndpointConfigured: false,
      viewportBounds: { w: 1280, h: 720 },
    })
    expect(visionResult.capabilityNotice).toBeUndefined()

    // Suppressed when Vision Grounder sidecar is configured
    const grounderResult = fuseOcrWithUiTree({
      uiElements: sparseCanvasUi,
      ocrLines: [],
      imageCapable: false,
      groundingEndpointConfigured: true,
      viewportBounds: { w: 1280, h: 720 },
    })
    expect(grounderResult.capabilityNotice).toBeUndefined()
  })
})
