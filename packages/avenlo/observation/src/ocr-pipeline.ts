/**
 * Dual-layer RAM-only local OCR service for `@deepseek-ai/dsh-avenlo-observation`.
 * Layer 1 runs a persistent warm WinRT `Windows.Media.Ocr` helper on `win32` (`< 40 ms` warm target),
 * and Layer 2 falls back to a persistent `local-pdf-ocr.mjs --persistent` `recognize_png` NDJSON worker
 * backed by `PaddleOCR v5 ONNX` (`AVENLO_BUNDLED_OCR_DIR`), with zero temp disk writes.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { clampInt, pickDefined, PNG_SIGNATURE, runWithAbortSignal } from './internal-utils.ts'
import {
  ObservationError,
  toAbortedObservationError,
  type DualLayerOcrResult,
  type OcrEngineKind,
  type OcrProvider,
  type OcrTextLine,
} from './types.ts'
import {
  assertSignalNotAborted,
  DEFAULT_PERSISTENT_IDLE_MS,
  isPlainObject,
  MAX_SCREENSHOT_PNG_BYTES,
  reportObservationUnexpectedFallback,
  sanitizeUiText,
  scrubUiSecretValue,
} from './ui-tree-utils.ts'

const MAX_OCR_TEXT_CODEPOINTS = 240
const MAX_OCR_LINES = 400
const DEFAULT_LAYER1_TIMEOUT_MS = 4_000
const DEFAULT_LAYER2_TIMEOUT_MS = 15_000
const GRACEFUL_SHUTDOWN_MS = 1_000
const WINRT_HAN_SPACE_RE = /(?<=\p{Script=Han}) (?=\p{Script=Han})/gu

const CLEAN_ENV_ALLOWLIST = [
  'TEMP',
  'TMP',
  'TMPDIR',
  'LOCALAPPDATA',
  'SystemRoot',
  'SYSTEMROOT',
  'WINDIR',
  'AVENLO_BUNDLED_OCR_DIR',
] as const

/** Raw OCR line returned by a Layer 1 or Layer 2 OCR backend before normalization. */
export interface RawOcrBackendLine {
  readonly text: string
  readonly bounds?: {
    readonly x: number
    readonly y: number
    readonly w: number
    readonly h: number
  }
  readonly x?: number
  readonly y?: number
  readonly w?: number
  readonly h?: number
  readonly confidence?: number
}

/** Raw recognition outcome returned by an injected or native Layer 1 / Layer 2 OCR backend. */
export interface RawOcrBackendResult {
  readonly ok: boolean
  readonly fullText?: string
  readonly lines?: readonly RawOcrBackendLine[]
  readonly reason?: string
}

/** Resolved runtime and model directories for `PaddleOCR v5 ONNX`. */
export interface PaddleOcrDirectories {
  readonly runtimeDirectory: string
  readonly modelDirectory: string
}

/** Custom child-process spawn hook used by tests. */
export type OcrProcessSpawner = (
  command: string,
  args: readonly string[],
  options: {
    readonly env: NodeJS.ProcessEnv
    readonly stdio: ['pipe', 'pipe', 'pipe'] | ['pipe', 'pipe', 'pipe', 'ipc']
    readonly serialization?: 'advanced' | 'json'
    readonly windowsHide: boolean
  },
) => ChildProcess

/** Configuration and test-injection seams for {@link DualLayerOcrService}. */
export interface DualLayerOcrServiceOptions {
  /** Override primary OCR engine (defaults to `'windows_media_ocr'`; desktop sets `'paddle_ocr_v5_onnx'`). */
  readonly primaryEngine?: OcrEngineKind
  /** Override host platform (defaults to `process.platform`). */
  readonly platform?: NodeJS.Platform
  /** Explicit `AVENLO_BUNDLED_OCR_DIR` override (defaults to `process.env.AVENLO_BUNDLED_OCR_DIR`). */
  readonly bundledOcrDir?: string
  /** Explicit `runtime` directory override for `PaddleOCR v5 ONNX`. */
  readonly runtimeDirectory?: string
  /** Explicit `models` directory override for `PaddleOCR v5 ONNX`. */
  readonly modelDirectory?: string
  /** Explicit path to `local-pdf-ocr.mjs` worker script. */
  readonly paddleWorkerScriptPath?: string
  /** Idle worker recycle timeout in milliseconds (0 disables idle recycle, default 60s). */
  readonly idleTimeoutMs?: number
  /** Per-call timeout for Layer 1 (`Windows.Media.Ocr`) in milliseconds (default 4s). */
  readonly layer1TimeoutMs?: number
  /** Per-call timeout for Layer 2 (`PaddleOCR v5 ONNX`) in milliseconds (default 15s). */
  readonly layer2TimeoutMs?: number
  /** Optional Layer 1 test injection hook overriding native WinRT `Windows.Media.Ocr`. */
  readonly layer1Recognize?: (pngBytes: Uint8Array, signal: AbortSignal) => Promise<RawOcrBackendResult>
  /** Optional Layer 2 test injection hook overriding `local-pdf-ocr.mjs` subprocess. */
  readonly layer2Recognize?: (pngBytes: Uint8Array, signal: AbortSignal) => Promise<RawOcrBackendResult>
  /** Optional custom process spawner for Layer 1 WinRT worker (tests). */
  readonly spawnWinRtWorker?: OcrProcessSpawner
  /** Optional custom process spawner for Layer 2 Paddle worker (tests). */
  readonly spawnPaddleWorker?: OcrProcessSpawner
  /** Optional Node executable path override for Layer 2 worker (tests). */
  readonly execPath?: string
}

function hasValidPngSignature(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_SIGNATURE.length || bytes.byteLength > MAX_SCREENSHOT_PNG_BYTES * 2) return false
  return PNG_SIGNATURE.every((b, i) => bytes[i] === b)
}

function buildCleanWorkerEnv(bundledDirOverride?: string): Record<string, string> {
  const env: Record<string, string> = { ELECTRON_RUN_AS_NODE: '1' }
  for (const key of CLEAN_ENV_ALLOWLIST) {
    const val = process.env[key]
    if (typeof val === 'string' && val.trim().length > 0) {
      env[key] = val
    }
  }
  if (typeof bundledDirOverride === 'string' && bundledDirOverride.trim().length > 0) {
    env.AVENLO_BUNDLED_OCR_DIR = bundledDirOverride.trim()
  }
  return env
}

/**
 * Resolve `runtime` and `models` directories from explicit options or `AVENLO_BUNDLED_OCR_DIR`.
 * Returns `undefined` without throwing when the runtime bundle is not configured or missing on disk.
 * @param options - Optional directory overrides and environment source.
 * @returns Verified runtime and model directory paths, or `undefined` when unavailable.
 */
export function resolvePaddleOcrDirectories(options: {
  readonly bundledOcrDir?: string
  readonly runtimeDirectory?: string
  readonly modelDirectory?: string
  readonly sourceEnv?: NodeJS.ProcessEnv
} = {}): PaddleOcrDirectories | undefined {
  const reqRuntime = typeof options.runtimeDirectory === 'string' ? options.runtimeDirectory.trim() : ''
  const reqModel = typeof options.modelDirectory === 'string' ? options.modelDirectory.trim() : ''
  if (reqRuntime.length > 0 && reqModel.length > 0) {
    if (!existsSync(reqRuntime) || !existsSync(reqModel)) return undefined
    return { runtimeDirectory: reqRuntime, modelDirectory: reqModel }
  }

  const rawRoot = options.bundledOcrDir ?? (options.sourceEnv ?? process.env).AVENLO_BUNDLED_OCR_DIR
  if (typeof rawRoot !== 'string' || /[\r\n\t\0]/u.test(rawRoot)) return undefined
  const root = rawRoot.trim()
  if (root.length === 0 || !isAbsolute(root)) return undefined
  const runtimeDirectory = join(root, 'runtime')
  const modelDirectory = join(root, 'models')
  if (!existsSync(runtimeDirectory) || !existsSync(modelDirectory)) return undefined
  return { runtimeDirectory, modelDirectory }
}

/**
 * Resolve the path to `packages/avenlo/knowledge/assets/local-pdf-ocr.mjs` across source,
 * compiled `lib/types`, and unpacked ASAR layouts without hardcoding machine paths.
 * @param explicitPath - Optional explicit override path to the local OCR worker script.
 * @returns Resolved filesystem path to `local-pdf-ocr.mjs`.
 */
export function resolveLocalOcrWorkerScript(explicitPath?: string): string {
  if (typeof explicitPath === 'string' && explicitPath.trim().length > 0) {
    return explicitPath.trim()
  }
  const primaryCandidate = fileURLToPath(new URL('../../knowledge/assets/local-pdf-ocr.mjs', import.meta.url))
  const candidates = [
    primaryCandidate,
    fileURLToPath(new URL('../../../knowledge/assets/local-pdf-ocr.mjs', import.meta.url)),
    fileURLToPath(new URL('../../../dsh-avenlo-knowledge/assets/local-pdf-ocr.mjs', import.meta.url)),
    fileURLToPath(new URL('../../../../dsh-avenlo-knowledge/assets/local-pdf-ocr.mjs', import.meta.url)),
  ]
  for (const candidate of candidates) {
    const sepChar = join('a', 'b').slice(1, 2)
    const asarToken = `${sepChar}app.asar${sepChar}`
    const idx = candidate.indexOf(asarToken)
    if (idx !== -1) {
      const unpacked = `${candidate.slice(0, idx)}${asarToken.slice(0, -1)}.unpacked${candidate.slice(idx + asarToken.length - 1)}`
      if (existsSync(unpacked)) return unpacked
    }
    if (existsSync(candidate)) return candidate
  }
  return primaryCandidate
}

function normalizeOcrLines(
  rawLines: readonly RawOcrBackendLine[] | undefined,
  rawFullText: string | undefined,
  engine: OcrEngineKind,
): { readonly fullText: string; readonly lines: readonly OcrTextLine[] } {
  const normalized: OcrTextLine[] = []
  let index = 0

  if (rawLines !== undefined) {
    for (const raw of rawLines) {
      if (normalized.length >= MAX_OCR_LINES) break
      const rawText = engine === 'windows_media_ocr' ? raw.text.replace(WINRT_HAN_SPACE_RE, '') : raw.text
      const cleanText = sanitizeUiText(scrubUiSecretValue(rawText), MAX_OCR_TEXT_CODEPOINTS)
      if (cleanText.length === 0) continue

      const bx = raw.bounds?.x ?? raw.x ?? 0
      const by = raw.bounds?.y ?? raw.y ?? 0
      const bw = raw.bounds?.w ?? raw.w ?? 0
      const bh = raw.bounds?.h ?? raw.h ?? 0
      const x = Number.isFinite(bx) ? Math.max(0, Math.round(bx)) : 0
      const y = Number.isFinite(by) ? Math.max(0, Math.round(by)) : 0
      const w = Number.isFinite(bw) ? Math.max(0, Math.round(bw)) : 0
      const h = Number.isFinite(bh) ? Math.max(0, Math.round(bh)) : 0
      const confidence = typeof raw.confidence === 'number' && Number.isFinite(raw.confidence)
        ? Math.min(1, Math.max(0, Math.round(raw.confidence * 1000) / 1000))
        : undefined

      index += 1
      normalized.push({
        id: `ocr_${String(index)}`,
        text: cleanText,
        bounds: { x, y, w, h },
        center: { x: x + Math.floor(w / 2), y: y + Math.floor(h / 2) },
        ...(confidence === undefined ? {} : { confidence }),
        engine,
      })
    }
  }

  const sanitizedLines = typeof rawFullText === 'string'
    ? rawFullText
      .split(/\r?\n/u)
      .map(s => engine === 'windows_media_ocr' ? s.replace(WINRT_HAN_SPACE_RE, '') : s)
      .map(segment => sanitizeUiText(scrubUiSecretValue(segment), 2048))
      .filter(segment => segment.length > 0)
    : []
  const sanitizedFull = sanitizedLines.join('\n').slice(0, 8192)
  const fullText = sanitizedFull.length > 0
    ? sanitizedFull
    : normalized.map(line => line.text).join('\n')

  if (normalized.length === 0 && fullText.length > 0) {
    for (const line of fullText.split(/\r?\n/u)) {
      if (index >= MAX_OCR_LINES) break
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      index += 1
      normalized.push({
        id: `ocr_${String(index)}`,
        text: trimmed,
        bounds: { x: 0, y: 0, w: 0, h: 0 },
        center: { x: 0, y: 0 },
        engine,
      })
    }
  }

  return { fullText, lines: normalized }
}

const WINRT_PERSISTENT_SCRIPT = [
  '$ErrorActionPreference = "Stop"',
  '[Console]::InputEncoding = [System.Text.Encoding]::UTF8',
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  '[void][System.Reflection.Assembly]::LoadWithPartialName("System.Runtime.WindowsRuntime")',
  '[void][System.Reflection.Assembly]::LoadWithPartialName("System.Web.Extensions")',
  '$asTaskGeneric = $null',
  'foreach ($m in [System.WindowsRuntimeSystemExtensions].GetMethods()) {',
  "  if ($m.Name -eq 'AsTask' -and $m.GetParameters().Count -eq 1 -and $m.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1') { $asTaskGeneric = $m; break }",
  '}',
  'if ($null -eq $asTaskGeneric) {',
  '  [Console]::Out.WriteLine(\'{"ready":false,"reason":"winrt_ocr_unavailable"}\')',
  '  [Console]::Out.Flush()',
  '  exit 0',
  '}',
  '[void][Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]',
  '[void][Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]',
  '[void][Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType=WindowsRuntime]',
  '[void][Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime]',
  '$decType = [Windows.Graphics.Imaging.BitmapDecoder]',
  '$mDec = $asTaskGeneric.MakeGenericMethod($decType)',
  '$mBmp = $asTaskGeneric.MakeGenericMethod([Windows.Graphics.Imaging.SoftwareBitmap])',
  '$mOcr = $asTaskGeneric.MakeGenericMethod([Windows.Media.Ocr.OcrResult])',
  '$eng = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()',
  'if ($null -eq $eng) {',
  '  foreach ($tag in @("zh-Hans-CN", "en-US")) {',
  '    try {',
  '      $lang = New-Object Windows.Globalization.Language($tag)',
  '      $eng = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)',
  '      if ($null -ne $eng) { break }',
  '    } catch { $null = $_ }',
  '  }',
  '}',
  'if ($null -eq $eng) {',
  '  [Console]::Out.WriteLine(\'{"ready":false,"reason":"winrt_ocr_unavailable"}\')',
  '  [Console]::Out.Flush()',
  '  exit 0',
  '}',
  '$ser = New-Object System.Web.Script.Serialization.JavaScriptSerializer',
  '$ser.MaxJsonLength = 16777216',
  '$sb = New-Object System.Text.StringBuilder 4096',
  '$jsonEscChars = [char[]](@(34, 92) + (0..31))',
  'function AppendJsonStr([System.Text.StringBuilder]$target, [string]$s) {',
  '  [void]$target.Append(\'"\')',
  '  if ($null -ne $s -and $s.Length -gt 0) {',
  '    if ($s.IndexOfAny($jsonEscChars) -lt 0) {',
  '      [void]$target.Append($s)',
  '    } else {',
  '      foreach ($ch in $s.ToCharArray()) {',
  '        $code = [int]$ch',
  '        switch ($code) {',
  '          34 { [void]$target.Append(\'\\"\') }',
  '          92 { [void]$target.Append(\'\\\\\') }',
  '          8  { [void]$target.Append(\'\\b\') }',
  '          12 { [void]$target.Append(\'\\f\') }',
  '          10 { [void]$target.Append(\'\\n\') }',
  '          13 { [void]$target.Append(\'\\r\') }',
  '          9  { [void]$target.Append(\'\\t\') }',
  '          default {',
  '            if ($code -lt 32) { [void]$target.Append(\'\\u\').Append($code.ToString("x4")) }',
  '            else { [void]$target.Append($ch) }',
  '          }',
  '        }',
  '      }',
  '    }',
  '  }',
  '  [void]$target.Append(\'"\')',
  '}',
  'function AwaitCached($op, $m) { $t = $m.Invoke($null, @($op)); [void]$t.Wait(-1); $t.Result }',
  '[Console]::Out.WriteLine(\'{"ready":true}\')',
  '[Console]::Out.Flush()',
  'while ($null -ne ($rawLine = [Console]::In.ReadLine())) {',
  '  $trimmed = $rawLine.Trim()',
  '  if ($trimmed.Length -eq 0) { continue }',
  '  try { $req = $ser.DeserializeObject($trimmed) } catch { continue }',
  '  if ($null -eq $req -or $req["op"] -eq "shutdown") { break }',
  '  $reqId = [string]$req["id"]',
  '  $ms = $null; $ras = $null; $sbmp = $null',
  '  try {',
  '    $bytes = [Convert]::FromBase64String([string]$req["pngBase64"])',
  '    $ms = New-Object System.IO.MemoryStream(,$bytes)',
  '    $ras = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($ms)',
  '    $dec = AwaitCached ($decType::CreateAsync($ras)) $mDec',
  '    $sbmp = AwaitCached ($dec.GetSoftwareBitmapAsync()) $mBmp',
  '    $res = AwaitCached ($eng.RecognizeAsync($sbmp)) $mOcr',
  '    [void]$sb.Clear()',
  '    [void]$sb.Append(\'{"id":\')',
  '    AppendJsonStr $sb $reqId',
  '    [void]$sb.Append(\',"ok":true,"fullText":\')',
  '    AppendJsonStr $sb ([string]$res.Text)',
  '    [void]$sb.Append(\',"lines":[\')',
  '    $firstLine = $true',
  '    foreach ($line in $res.Lines) {',
  '      if (-not $firstLine) { [void]$sb.Append(",") }',
  '      $firstLine = $false',
  '      $minX = [double]::PositiveInfinity; $minY = [double]::PositiveInfinity',
  '      $maxX = [double]::NegativeInfinity; $maxY = [double]::NegativeInfinity',
  '      foreach ($w in $line.Words) {',
  '        $r = $w.BoundingRect',
  '        if ($r.X -lt $minX) { $minX = $r.X }',
  '        if ($r.Y -lt $minY) { $minY = $r.Y }',
  '        $rx = $r.X + $r.Width; if ($rx -gt $maxX) { $maxX = $rx }',
  '        $ry = $r.Y + $r.Height; if ($ry -gt $maxY) { $maxY = $ry }',
  '      }',
  '      $bx = if ([double]::IsInfinity($minX)) { 0 } else { [int][Math]::Round($minX) }',
  '      $by = if ([double]::IsInfinity($minY)) { 0 } else { [int][Math]::Round($minY) }',
  '      $bw = if ([double]::IsInfinity($maxX)) { 0 } else { [Math]::Max(0, [int][Math]::Round($maxX - $minX)) }',
  '      $bh = if ([double]::IsInfinity($maxY)) { 0 } else { [Math]::Max(0, [int][Math]::Round($maxY - $minY)) }',
  '      [void]$sb.Append(\'{"text":\')',
  '      AppendJsonStr $sb ([string]$line.Text)',
  '      [void]$sb.Append(\',"x":\').Append($bx).Append(\',"y":\').Append($by).Append(\',"w":\').Append($bw).Append(\',"h":\').Append($bh).Append("}")',
  '    }',
  '    [void]$sb.Append("]}")',
  '    [Console]::Out.WriteLine($sb.ToString())',
  '    [Console]::Out.Flush()',
  '  } catch {',
  '    [void]$sb.Clear()',
  '    [void]$sb.Append(\'{"id":\')',
  '    AppendJsonStr $sb $reqId',
  '    [void]$sb.Append(\',"ok":false,"reason":"winrt_ocr_failed"}\')',
  '    [Console]::Out.WriteLine($sb.ToString())',
  '    [Console]::Out.Flush()',
  '  } finally {',
  '    if ($null -ne $sbmp) { $sbmp.Dispose() }',
  '    if ($null -ne $ras) { $ras.Dispose() }',
  '    if ($null -ne $ms) { $ms.Dispose() }',
  '  }',
  '}',
].join('\n')

interface PendingWorkerRequest {
  readonly resolve: (value: RawOcrBackendResult) => void
}

interface ActiveWorkerHandle {
  readonly process: ChildProcess
  readonly pending: Map<string, PendingWorkerRequest>
  exited: boolean
  readyResolved: boolean
  readyResolve?: (ready: boolean) => void
  readonly usesIpc?: boolean
  readonly onParentExit?: () => void
}

function defaultSpawnProcess(
  command: string,
  args: readonly string[],
  options: {
    readonly env: NodeJS.ProcessEnv
    readonly stdio: ['pipe', 'pipe', 'pipe'] | ['pipe', 'pipe', 'pipe', 'ipc']
    readonly serialization?: 'advanced' | 'json'
    readonly windowsHide: boolean
  },
): ChildProcess {
  return spawn(command, args, options)
}

function attachParentExitKill(handle: ActiveWorkerHandle): () => void {
  const syncKill = (): void => {
    try {
      handle.process.kill('SIGKILL')
    } catch (error) {
      // Ignore already-exited worker.
      reportObservationUnexpectedFallback('ocr worker parent-exit kill', error, 'process')
    }
  }
  process.once('exit', syncKill)
  return () => {
    process.off('exit', syncKill)
  }
}

function parseWorkerLinesPayload(raw: unknown): readonly RawOcrBackendLine[] {
  if (!Array.isArray(raw)) return []
  const lines: RawOcrBackendLine[] = []
  for (const item of raw) {
    if (!isPlainObject(item) || typeof item.text !== 'string') continue
    const rawBounds = isPlainObject(item.bounds) ? item.bounds : item
    const x = typeof rawBounds.x === 'number' && Number.isFinite(rawBounds.x) ? rawBounds.x : 0
    const y = typeof rawBounds.y === 'number' && Number.isFinite(rawBounds.y) ? rawBounds.y : 0
    const w = typeof rawBounds.w === 'number' && Number.isFinite(rawBounds.w) ? rawBounds.w : 0
    const h = typeof rawBounds.h === 'number' && Number.isFinite(rawBounds.h) ? rawBounds.h : 0
    const confidence = typeof item.confidence === 'number' && Number.isFinite(item.confidence)
      ? item.confidence
      : undefined
    lines.push({
      text: item.text,
      bounds: { x, y, w, h },
      ...(confidence === undefined ? {} : { confidence }),
    })
  }
  return lines
}

function teardownWorkerHandle(handle: ActiveWorkerHandle, disposeReason: string, immediateKill = false): void {
  handle.exited = true
  handle.onParentExit?.()
  for (const [id, pending] of handle.pending.entries()) {
    handle.pending.delete(id)
    pending.resolve({ ok: false, reason: disposeReason })
  }
  if (immediateKill) {
    try { handle.process.kill('SIGKILL') } catch (error) {
      reportObservationUnexpectedFallback('ocr worker teardown kill', error, 'process')
    }
    return
  }
  try {
    if (handle.usesIpc && handle.process.connected && typeof handle.process.send === 'function') {
      handle.process.send({ op: 'shutdown' })
    } else if (handle.process.stdin !== null && handle.process.stdin.writable && !handle.process.stdin.destroyed) {
      handle.process.stdin.write(`${JSON.stringify({ op: 'shutdown' })}\n`)
      handle.process.stdin.end()
    }
  } catch (error) {
    // Ignore pipe/IPC teardown failures.
    reportObservationUnexpectedFallback('ocr worker shutdown write', error, 'child-stream')
  }
  const killTimer = setTimeout(() => {
    try {
      handle.process.kill('SIGKILL')
    } catch (error) {
      // Ignore already-exited process.
      reportObservationUnexpectedFallback('ocr worker teardown kill', error, 'process')
    }
  }, GRACEFUL_SHUTDOWN_MS)
  killTimer.unref()
  handle.process.once('exit', () => {
    clearTimeout(killTimer)
  })
}

function dispatchWorkerRequestWithTransport(params: {
  readonly worker: ActiveWorkerHandle
  readonly reqId: string
  readonly timeoutMs: number
  readonly timeoutReason: string
  readonly pipeClosedReason: string
  readonly writeFailedReason: string
  readonly signal: AbortSignal
  readonly onScheduleIdle: () => void
  readonly onTeardown: (worker: ActiveWorkerHandle, reason?: 'timeout' | 'abort' | 'transport') => void
  readonly sendFrame: (worker: ActiveWorkerHandle) => 'ok' | 'closed' | 'failed'
}): Promise<RawOcrBackendResult> {
  const {
    worker,
    reqId,
    timeoutMs,
    timeoutReason,
    pipeClosedReason,
    writeFailedReason,
    signal,
    onScheduleIdle,
    onTeardown,
    sendFrame,
  } = params

  return new Promise<RawOcrBackendResult>((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      worker.pending.delete(reqId)
      signal.removeEventListener('abort', onAbort)
      onTeardown(worker, 'timeout')
      resolve({ ok: false, reason: timeoutReason })
    }, timeoutMs)
    timer.unref()

    const onAbort = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      worker.pending.delete(reqId)
      onTeardown(worker, 'abort')
      reject(toAbortedObservationError(signal.reason))
    }

    const cleanup = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    }

    signal.addEventListener('abort', onAbort, { once: true })
    worker.pending.set(reqId, {
      resolve: (result) => {
        if (settled) return
        settled = true
        cleanup()
        onScheduleIdle()
        resolve(result)
      },
    })

    const sendStatus = sendFrame(worker)
    if (sendStatus !== 'ok') {
      settled = true
      worker.pending.delete(reqId)
      cleanup()
      onTeardown(worker)
      resolve({ ok: false, reason: sendStatus === 'closed' ? pipeClosedReason : writeFailedReason })
    }
  })
}

/** Send one IPC message treating `send() === false` as normal >64KB backpressure unless `cb(err)` fails. */
export function sendIpcRequestFrame(
  proc: Pick<ChildProcess, 'connected' | 'send'>,
  payload: Readonly<Record<string, unknown>>,
  onError: () => void,
): 'ok' | 'closed' | 'failed' {
  if (!proc.connected || typeof proc.send !== 'function') return 'closed'
  try {
    proc.send(payload, (err: Error | null) => { if (err !== null) onError() })
    return 'ok'
  } catch { return 'failed' }
}

function dispatchWorkerRequest(params: {
  readonly worker: ActiveWorkerHandle
  readonly reqId: string
  readonly transport: 'ndjson' | 'ipc'
  readonly requestPayload: Readonly<Record<string, unknown>>
  readonly timeoutMs: number
  readonly timeoutReason: string
  readonly pipeClosedReason: string
  readonly writeFailedReason: string
  readonly signal: AbortSignal
  readonly onScheduleIdle: () => void
  readonly onTeardown: (worker: ActiveWorkerHandle, reason?: 'timeout' | 'abort' | 'transport') => void
}): Promise<RawOcrBackendResult> {
  return dispatchWorkerRequestWithTransport({
    ...params,
    sendFrame: (worker) => {
      if (params.transport === 'ipc') {
        return sendIpcRequestFrame(worker.process, params.requestPayload, () => {
          const entry = worker.pending.get(params.reqId)
          if (entry === undefined) return
          worker.pending.delete(params.reqId); params.onTeardown(worker, 'transport'); entry.resolve({ ok: false, reason: params.writeFailedReason })
        })
      }
      const stdin = worker.process.stdin
      if (stdin === null || stdin.destroyed || !stdin.writable) return 'closed'
      try {
        stdin.write(`${JSON.stringify(params.requestPayload)}\n`, 'utf8')
        return 'ok'
      } catch {
        return 'failed'
      }
    },
  })
}

const OCR_COOLDOWN_STEPS_MS = [5_000, 15_000, 60_000] as const

class ManagedNdjsonWorker {
  protected active: ActiveWorkerHandle | undefined
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  protected seq = 0
  protected disposed = false
  private unavailableUntilMs = 0
  private consecutiveFailures = 0

  constructor(
    protected readonly idleTimeoutMs: number,
    private readonly disposeReason: string,
  ) {}

  protected isInCooldown(): boolean { return Date.now() < this.unavailableUntilMs }
  protected resetCooldown(): void { this.consecutiveFailures = 0; this.unavailableUntilMs = 0 }
  protected markUnavailableCooldown(): void {
    const idx = Math.min(this.consecutiveFailures, OCR_COOLDOWN_STEPS_MS.length - 1)
    this.consecutiveFailures += 1
    this.unavailableUntilMs = Date.now() + (OCR_COOLDOWN_STEPS_MS[idx] ?? 60_000)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.recycleIdle()
  }

  recycleIdle(): void {
    this.clearIdleTimer()
    const current = this.active
    if (current !== undefined && current.pending.size > 0 && !this.disposed) return
    this.active = undefined
    if (current !== undefined) teardownWorkerHandle(current, this.disposeReason)
  }

  protected clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
  }

  protected scheduleIdleTimer(): void {
    this.clearIdleTimer()
    if (this.disposed || this.idleTimeoutMs <= 0) return
    const current = this.active
    if (current === undefined || current.exited || current.pending.size > 0) return
    current.process.unref()
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      if (this.active === current && current.pending.size === 0) {
        this.active = undefined
        teardownWorkerHandle(current, this.disposeReason)
      }
    }, this.idleTimeoutMs)
    this.idleTimer.unref()
  }

  protected dropAndTeardown(handle: ActiveWorkerHandle, immediateKill = false): void {
    if (this.active === handle) this.active = undefined
    teardownWorkerHandle(handle, this.disposeReason, immediateKill)
  }

  protected attachWorkerChild(
    child: ChildProcess,
    opts: {
      readonly usesIpc?: boolean
      readonly readyResolved: boolean
      readonly onMessage: (handle: ActiveWorkerHandle, parsed: unknown) => void
      readonly onError?: () => void
      readonly onExit: (handle: ActiveWorkerHandle) => void
      readonly onJsonError?: (error: unknown) => void
    },
  ): ActiveWorkerHandle {
    const handle: ActiveWorkerHandle & { onParentExit?: () => void } = {
      process: child,
      pending: new Map(),
      exited: false,
      readyResolved: opts.readyResolved,
      ...(opts.usesIpc === undefined ? {} : { usesIpc: opts.usesIpc }),
    }
    const detachParentExit = attachParentExitKill(handle)
    handle.onParentExit = detachParentExit
    this.active = handle

    if (opts.usesIpc === true) child.on('message', (msg) => { opts.onMessage(handle, msg) })
    if (child.stdout !== null) {
      createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
        const trimmed = line.trim()
        if (trimmed.length === 0) return
        try {
          opts.onMessage(handle, JSON.parse(trimmed))
        } catch (error) {
          opts.onJsonError?.(error)
        }
      })
    }
    child.once('error', () => {
      opts.onError?.()
      opts.onExit(handle)
    })
    child.once('exit', () => {
      detachParentExit()
      opts.onExit(handle)
    })
    child.stdin?.on('error', () => undefined)
    child.stderr?.resume()
    return handle
  }

  protected resolveWorkerReply(handle: ActiveWorkerHandle, parsed: Readonly<Record<string, unknown>>, failFallback: string): void {
    if (typeof parsed.id !== 'string') return
    const pending = handle.pending.get(parsed.id)
    if (pending === undefined) return
    handle.pending.delete(parsed.id)
    pending.resolve(
      parsed.ok === true
        ? {
          ok: true,
          fullText: typeof parsed.fullText === 'string' ? parsed.fullText : '',
          lines: parseWorkerLinesPayload(parsed.lines),
        }
        : {
          ok: false,
          reason: typeof parsed.reason === 'string' ? parsed.reason : failFallback,
        },
    )
  }

  protected rejectPendingOnExit(handle: ActiveWorkerHandle, reason: string): void {
    handle.exited = true
    handle.onParentExit?.()
    if (this.active === handle) this.active = undefined
    for (const [id, pending] of handle.pending.entries()) {
      handle.pending.delete(id)
      pending.resolve({ ok: false, reason })
    }
  }
}

class PersistentWinRtOcrWorker extends ManagedNdjsonWorker {
  private readyPromise: Promise<boolean> | undefined

  constructor(
    idleTimeoutMs: number,
    private readonly timeoutMs: number,
    private readonly spawnProc: OcrProcessSpawner,
  ) {
    super(idleTimeoutMs, 'winrt_ocr_disposed')
  }

  async recognize(pngBytes: Uint8Array, signal: AbortSignal): Promise<RawOcrBackendResult> {
    if (this.disposed || this.isInCooldown()) return { ok: false, reason: 'winrt_ocr_unavailable' }
    assertSignalNotAborted(signal)

    const ready = await this.ensureReady(signal)
    const worker = this.active
    if (!ready || worker === undefined || worker.exited) return { ok: false, reason: 'winrt_ocr_unavailable' }

    const reqId = `winrt-${String(++this.seq)}`
    const pngBase64 = Buffer.from(pngBytes.buffer, pngBytes.byteOffset, pngBytes.byteLength).toString('base64')
    this.clearIdleTimer()

    return dispatchWorkerRequest({
      worker, reqId, transport: 'ndjson',
      requestPayload: { id: reqId, op: 'recognize', pngBase64 },
      timeoutMs: this.timeoutMs, timeoutReason: 'winrt_ocr_timeout',
      pipeClosedReason: 'winrt_ocr_pipe_closed', writeFailedReason: 'winrt_ocr_write_failed',
      signal, onScheduleIdle: () => { this.scheduleIdleTimer() },
      onTeardown: (handle, reason) => {
        if (reason !== 'abort') this.markUnavailableCooldown()
        this.readyPromise = undefined; this.dropAndTeardown(handle, reason === 'timeout' || reason === 'abort')
      },
    })
  }

  override dispose(): void {
    this.readyPromise = undefined
    super.dispose()
  }

  override recycleIdle(): void {
    if (this.active !== undefined && this.active.pending.size === 0) this.readyPromise = undefined
    super.recycleIdle()
  }

  private async ensureReady(signal: AbortSignal): Promise<boolean> {
    if (this.active !== undefined && !this.active.exited && this.readyPromise !== undefined) {
      const readyPromise = this.readyPromise
      return runWithAbortSignal(signal, () => readyPromise).catch(() => {
        assertSignalNotAborted(signal)
        return false
      })
    }

    const encodedCommand = Buffer.from(WINRT_PERSISTENT_SCRIPT, 'utf16le').toString('base64')
    let child: ChildProcess
    try {
      child = this.spawnProc(
        'powershell.exe',
        ['-NoProfile', '-STA', '-EncodedCommand', encodedCommand],
        { env: buildCleanWorkerEnv(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
      )
    } catch {
      this.markUnavailableCooldown()
      return false
    }

    let resolveReadyFn: ((ready: boolean) => void) | undefined
    const readyPromise = new Promise<boolean>((resolveReady) => { resolveReadyFn = resolveReady })
    this.readyPromise = readyPromise

    const handle = this.attachWorkerChild(child, {
      readyResolved: false,
      onMessage: (h, msg) => {
        if (!isPlainObject(msg)) return
        if (!h.readyResolved && typeof msg.ready === 'boolean') {
          h.readyResolved = true
          if (!msg.ready) { this.markUnavailableCooldown() } else { this.resetCooldown() }
          h.readyResolve?.(msg.ready)
          return
        }
        if (msg.ok === true) this.resetCooldown()
        this.resolveWorkerReply(h, msg, 'winrt_ocr_failed')
      },
      onError: () => { this.markUnavailableCooldown() },
      onExit: (h) => {
        if (this.active === h) this.readyPromise = undefined
        if (!h.readyResolved) {
          h.readyResolved = true
          h.readyResolve?.(false)
        }
        this.rejectPendingOnExit(h, 'winrt_ocr_exited')
      },
    })
    if (resolveReadyFn !== undefined) handle.readyResolve = resolveReadyFn

    const bootTimeout = setTimeout(() => {
      if (!handle.readyResolved) {
        handle.readyResolved = true
        this.markUnavailableCooldown()
        handle.readyResolve?.(false)
        this.readyPromise = undefined
        this.dropAndTeardown(handle)
      }
    }, Math.max(this.timeoutMs, 8_000))
    bootTimeout.unref()
    void readyPromise.finally(() => { clearTimeout(bootTimeout) })

    return runWithAbortSignal(signal, () => readyPromise).catch(() => {
      assertSignalNotAborted(signal)
      return false
    })
  }
}

class PersistentPaddlePngWorker extends ManagedNdjsonWorker {
  constructor(
    private readonly options: {
      readonly idleTimeoutMs: number
      readonly timeoutMs: number
      readonly bundledOcrDir?: string
      readonly runtimeDirectory?: string
      readonly modelDirectory?: string
      readonly workerScriptPath: string
      readonly execPath: string
      readonly spawnProc: OcrProcessSpawner
      readonly useIpc: boolean
    },
  ) {
    super(options.idleTimeoutMs, 'ocr_worker_disposed')
  }

  async recognize(pngBytes: Uint8Array, signal: AbortSignal): Promise<RawOcrBackendResult> {
    if (this.disposed) return { ok: false, reason: 'ocr_worker_disposed' }
    if (this.isInCooldown()) return { ok: false, reason: 'ocr_worker_unavailable' }
    assertSignalNotAborted(signal)

    const dirs = resolvePaddleOcrDirectories(pickDefined({
      bundledOcrDir: this.options.bundledOcrDir,
      runtimeDirectory: this.options.runtimeDirectory,
      modelDirectory: this.options.modelDirectory,
    }))
    if (dirs === undefined) return { ok: false, reason: 'ocr_runtime_missing' }

    const worker = this.ensureWorker()
    if (worker === undefined) return { ok: false, reason: 'ocr_runtime_missing' }

    const reqId = `paddle-${String(++this.seq)}`
    this.clearIdleTimer()
    const useIpcTransport = worker.usesIpc === true && typeof worker.process.send === 'function'

    return dispatchWorkerRequest({
      worker, reqId, transport: useIpcTransport ? 'ipc' : 'ndjson',
      requestPayload: {
        id: reqId, op: 'recognize_png',
        ...(useIpcTransport
          ? { bytes: pngBytes }
          : { pngBase64: Buffer.from(pngBytes.buffer, pngBytes.byteOffset, pngBytes.byteLength).toString('base64') }),
        runtimeDirectory: dirs.runtimeDirectory, modelDirectory: dirs.modelDirectory,
      },
      timeoutMs: this.options.timeoutMs, timeoutReason: 'ocr_recognition_timeout',
      pipeClosedReason: 'ocr_worker_pipe_closed', writeFailedReason: 'ocr_worker_write_failed',
      signal, onScheduleIdle: () => { this.scheduleIdleTimer() },
      onTeardown: (handle, reason) => { if (reason !== 'abort') this.markUnavailableCooldown(); this.dropAndTeardown(handle, reason === 'timeout' || reason === 'abort') },
    })
  }

  private ensureWorker(): ActiveWorkerHandle | undefined {
    if (this.active !== undefined && !this.active.exited) return this.active
    if (!existsSync(this.options.workerScriptPath)) return undefined
    let child: ChildProcess
    try {
      child = this.options.spawnProc(
        this.options.execPath,
        this.options.useIpc
          ? [this.options.workerScriptPath, '--persistent']
          : [this.options.workerScriptPath, '--persistent', '--ndjson'],
        {
          env: buildCleanWorkerEnv(this.options.bundledOcrDir),
          stdio: this.options.useIpc ? ['pipe', 'pipe', 'pipe', 'ipc'] : ['pipe', 'pipe', 'pipe'],
          ...(this.options.useIpc ? { serialization: 'advanced' as const } : {}),
          windowsHide: true,
        },
      )
    } catch {
      this.markUnavailableCooldown()
      return undefined
    }

    return this.attachWorkerChild(child, {
      usesIpc: this.options.useIpc && typeof child.send === 'function',
      readyResolved: true,
      onMessage: (h, msg) => {
        if (isPlainObject(msg)) {
          if (msg.ok === true) this.resetCooldown()
          this.resolveWorkerReply(h, msg, 'ocr_recognition_failed')
        }
      },
      onError: () => { this.markUnavailableCooldown() },
      onJsonError: (error) => { reportObservationUnexpectedFallback('ocr paddle stdout JSON parse', error, 'json') },
      onExit: (h) => { this.rejectPendingOnExit(h, 'ocr_worker_exited') },
    })
  }
}

/** Dual-layer RAM-only OCR service: `Windows.Media.Ocr` (WinRT) and `PaddleOCR v5 ONNX`. */
export class DualLayerOcrService implements OcrProvider {
  readonly id = 'dual-layer-local-ocr'
  private readonly platform: NodeJS.Platform
  private readonly winRtWorker: PersistentWinRtOcrWorker | undefined
  private readonly paddleWorker: PersistentPaddlePngWorker | undefined

  constructor(private readonly options: DualLayerOcrServiceOptions = {}) {
    this.platform = options.platform ?? process.platform
    const idleTimeoutMs = clampInt(options.idleTimeoutMs ?? DEFAULT_PERSISTENT_IDLE_MS, 0, Number.MAX_SAFE_INTEGER)
    const layer1TimeoutMs = clampInt(options.layer1TimeoutMs ?? DEFAULT_LAYER1_TIMEOUT_MS, 250, Number.MAX_SAFE_INTEGER)
    const layer2TimeoutMs = clampInt(options.layer2TimeoutMs ?? DEFAULT_LAYER2_TIMEOUT_MS, 500, Number.MAX_SAFE_INTEGER)
    if (options.layer1Recognize === undefined && this.platform === 'win32') {
      this.winRtWorker = new PersistentWinRtOcrWorker(idleTimeoutMs, layer1TimeoutMs, options.spawnWinRtWorker ?? defaultSpawnProcess)
    }
    if (options.layer2Recognize === undefined) {
      this.paddleWorker = new PersistentPaddlePngWorker({
        idleTimeoutMs, timeoutMs: layer2TimeoutMs,
        ...(options.bundledOcrDir === undefined ? {} : { bundledOcrDir: options.bundledOcrDir }),
        ...(options.runtimeDirectory === undefined ? {} : { runtimeDirectory: options.runtimeDirectory }),
        ...(options.modelDirectory === undefined ? {} : { modelDirectory: options.modelDirectory }),
        workerScriptPath: resolveLocalOcrWorkerScript(options.paddleWorkerScriptPath),
        execPath: options.execPath ?? process.execPath,
        spawnProc: options.spawnPaddleWorker ?? defaultSpawnProcess,
        useIpc: options.spawnPaddleWorker === undefined,
      })
    }
  }

  /** Release idle OCR worker processes without permanently shutting down the service. */
  hibernate(): void { this.winRtWorker?.recycleIdle(); this.paddleWorker?.recycleIdle() }

  /** Recognize text lines from an in-memory PNG using `primaryEngine` with fallback. */
  async recognizePng(pngBytes: Uint8Array, signal: AbortSignal): Promise<DualLayerOcrResult> {
    assertSignalNotAborted(signal)
    const started = performance.now()
    const elapsed = (): number => Math.round((performance.now() - started) * 100) / 100
    if (!hasValidPngSignature(pngBytes)) return { ok: false, elapsedMs: elapsed(), fullText: '', lines: [], reason: 'invalid_png' }
    const hasWinRt = this.options.layer1Recognize !== undefined || (this.platform === 'win32' && this.winRtWorker !== undefined)
    const runWinRt = () => hasWinRt
      ? this.runLayer('windows_media_ocr', () => this.options.layer1Recognize?.(pngBytes, signal) ?? this.winRtWorker?.recognize(pngBytes, signal), signal, elapsed)
      : Promise.resolve(undefined)
    const runPaddle = () => this.runLayer('paddle_ocr_v5_onnx', () => this.options.layer2Recognize?.(pngBytes, signal) ?? this.paddleWorker?.recognize(pngBytes, signal), signal, elapsed)
    const missing = (): DualLayerOcrResult => ({ ok: false, elapsedMs: elapsed(), fullText: '', lines: [], reason: 'ocr_runtime_missing' })
    if (this.options.primaryEngine === 'paddle_ocr_v5_onnx') {
      const paddleOut = await runPaddle()
      if (paddleOut?.ok) return paddleOut
      const winRtOut = await runWinRt()
      return winRtOut?.ok ? winRtOut : (paddleOut ?? missing())
    }
    const winRtOut = await runWinRt()
    if (winRtOut?.ok) return winRtOut
    return (await runPaddle()) ?? missing()
  }

  private async runLayer(
    engine: OcrEngineKind,
    invoke: () => Promise<RawOcrBackendResult | undefined> | undefined,
    signal: AbortSignal,
    elapsed: () => number,
  ): Promise<DualLayerOcrResult | undefined> {
    try {
      const outcome = await invoke()
      if (outcome?.ok === true) {
        const normalized = normalizeOcrLines(outcome.lines, outcome.fullText, engine)
        return { ok: true, engine, elapsedMs: elapsed(), fullText: normalized.fullText, lines: normalized.lines }
      }
      return engine === 'paddle_ocr_v5_onnx'
        ? { ok: false, elapsedMs: elapsed(), fullText: '', lines: [], reason: outcome?.reason ?? 'ocr_runtime_missing' }
        : undefined
    } catch (error: unknown) {
      if (signal.aborted || (error instanceof ObservationError && error.code === 'ABORTED')) {
        throw toAbortedObservationError(signal.aborted ? signal.reason : error)
      }
      return engine === 'paddle_ocr_v5_onnx'
        ? { ok: false, elapsedMs: elapsed(), fullText: '', lines: [], reason: 'ocr_runtime_missing' }
        : undefined
    }
  }

  /** Dispose persistent Layer 1 and Layer 2 OCR helper subprocesses cleanly. */
  dispose(): void { this.winRtWorker?.dispose(); this.paddleWorker?.dispose() }
}

/**
 * Convenience factory creating a {@link DualLayerOcrService} instance.
 * @param options - Optional OCR engine selection, timeout, and test override hooks.
 * @returns Configured {@link DualLayerOcrService} instance.
 */
export function createDualLayerOcrService(options: DualLayerOcrServiceOptions = {}): DualLayerOcrService {
  return new DualLayerOcrService(options)
}
