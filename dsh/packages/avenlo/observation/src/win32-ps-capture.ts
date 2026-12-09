/** Win32 PowerShell window/screenshot query builders and screenshot, window, sense, and watch-thumbnail JSON parsers. */
import type { ScreenScope } from './screen-target.ts'
import { ObservationError } from './types.ts'
import type {
  CaptureGeometry,
  ObservedWindow,
  RawForegroundSenseSample,
  RawWatchThumbnailSample,
} from './types.ts'
import {
  CAPTURE_WIN32,
  CAPTURE_WINDOW,
  MAX_RAW_SCREENSHOT_PIXELS,
  VISIBLE_WINDOW_CROP,
} from './win32-ps-bootstrap.ts'
import { isPlainObject, sanitizeUiText } from './win32-ps-input.ts'

/** Default maximum number of visible windows returned per enumeration. */
export const DEFAULT_WINDOW_LIMIT = 30
/** Default timeout in milliseconds for Windows PowerShell PNG screenshot capture. */
export const DEFAULT_SCREENSHOT_TIMEOUT_MS = 8000
/** Default maximum pixel width or height used for standard-detail screenshots. */
export const DEFAULT_STANDARD_SCREENSHOT_DIMENSION = 1568
/** Maximum pixel width or height allowed for captured PNG screenshots before proportional downscaling. */
export const MAX_SCREENSHOT_DIMENSION = 4096
/** Maximum PNG byte size accepted from local screenshot capture (10 MiB). */
export const MAX_SCREENSHOT_PNG_BYTES = 10 * 1024 * 1024

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const

function hasPngSignature(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_MAGIC.length) return false
  for (let i = 0; i < PNG_MAGIC.length; i += 1) {
    if (bytes[i] !== PNG_MAGIC[i]) return false
  }
  return true
}

/**
 * Build the strictly read-only PowerShell command enumerating visible window titles.
 * @param limit - Positive integer cap on returned windows (default 30).
 * @param scope - Optional display scope. Omit it to match an explicitly consented window across displays.
 * @returns PowerShell command string passed to `-Command`.
 */
export function buildPowerShellWindowQuery(limit: number = DEFAULT_WINDOW_LIMIT, scope?: ScreenScope): string {
  const safeLimit = Math.min(100, Math.max(1, Math.trunc(limit)))
  const displayFilter = scope?.kind === 'primary'
    ? '([System.Windows.Forms.Screen]::FromHandle($_.MainWindowHandle)).Primary'
    : scope?.kind === 'monitor'
      ? '([System.Windows.Forms.Screen]::FromHandle($_.MainWindowHandle)).DeviceName'
        + `.EndsWith('DISPLAY${String(scope.number)}', [StringComparison]::OrdinalIgnoreCase)`
      : ''
  const filter = displayFilter.length === 0 ? '' : ` -and $_.MainWindowHandle -ne [IntPtr]::Zero -and ${displayFilter}`
  return [
    '$ErrorActionPreference = "Stop"',
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
    ...(filter.length === 0 ? [] : ['Add-Type -AssemblyName System.Windows.Forms']),
    `Get-Process | Where-Object { $_.MainWindowTitle${filter} }`
      + ` | Select-Object -First ${String(safeLimit)} Id,ProcessName,MainWindowTitle | ConvertTo-Json -Compress`,
  ].join('\n')
}

function screenBounds(scope: ScreenScope): string[] {
  if (scope.kind === 'all') return ['  $bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen']
  const select = scope.kind === 'primary'
    ? '  $screen = [System.Windows.Forms.Screen]::PrimaryScreen'
    : '  $screen = [System.Windows.Forms.Screen]::AllScreens | Where-Object { '
      + `$_.DeviceName.EndsWith('DISPLAY${String(scope.number)}', [StringComparison]::OrdinalIgnoreCase)`
      + ' } | Select-Object -First 1'
  return [
    select,
    '  if ($null -eq $screen) { throw "指定屏幕不可用" }',
    '  $bounds = $screen.Bounds',
  ]
}

function windowBounds(targetPid: number, window: Pick<ObservedWindow, 'title' | 'processName'> | undefined): string[] {
  const expected = window === undefined ? undefined : Buffer.from(JSON.stringify(window), 'utf8').toString('base64')
  return [
    `  $targetPid = ${String(targetPid)}`,
    ...(expected === undefined ? [] : [
      `  $identity = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${expected}')) | ConvertFrom-Json`,
    ]),
    '  $proc = Get-Process -Id $targetPid -ErrorAction Stop',
    ...(expected === undefined ? [] : [
      '  if ($proc.MainWindowTitle.Trim() -cne $identity.title'
        + ' -or $proc.ProcessName.Trim() -ine $identity.processName) { throw "已授权窗口已变化" }',
    ]),
    '  $hwnd = $proc.MainWindowHandle',
    '  if ($hwnd -eq [IntPtr]::Zero -or -not [AvenloWin32Capture]::IsWindowVisible($hwnd)'
      + ' -or [AvenloWin32Capture]::IsIconic($hwnd)) { throw "目标窗口不可见或已最小化" }',
    '  $rect = New-Object AvenloWin32Capture+RECT',
    '  if (-not [AvenloWin32Capture]::GetWindowRect($hwnd, [ref]$rect)) { throw "无法读取目标窗口坐标" }',
    '  $bounds = [Drawing.Rectangle]::FromLTRB($rect.Left, $rect.Top, $rect.Right, $rect.Bottom)',
  ]
}

/**
 * Build a DPI-aware, in-memory PNG capture command. A consented window uses its own drawing surface through
 * PrintWindow, with DWM clipping. A consented screen uses its explicit desktop rectangle.
 * @param targetPid - Optional process id owning a target window, which takes precedence over a screen scope.
 * @param maxDimension - Maximum width or height of the emitted image (64–4096).
 * @param scope - Explicit desktop rectangle, which defaults to the primary screen.
 * @param window - Optional expected identity rechecked before and after capture.
 * @returns PowerShell command string passed to `-Command`.
 */
export function buildPowerShellScreenshotQuery(
  targetPid?: number,
  maxDimension: number = MAX_SCREENSHOT_DIMENSION,
  scope: ScreenScope = { kind: 'primary', label: 'screen' },
  window?: Pick<ObservedWindow, 'title' | 'processName'>,
): string {
  const safeMaxDim = Math.min(MAX_SCREENSHOT_DIMENSION, Math.max(64, Math.trunc(maxDimension)))
  if (targetPid !== undefined && (!Number.isSafeInteger(targetPid) || targetPid < 1 || targetPid > 0xffffffff)) {
    throw new ObservationError('INVALID_TARGET', 'observation: 窗口进程 ID 无效')
  }

  return [
    '$ErrorActionPreference = "Stop"',
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
    'try {',
    '  Add-Type -AssemblyName System.Drawing',
    ...(targetPid === undefined ? ['  Add-Type -AssemblyName System.Windows.Forms'] : []),
    ...CAPTURE_WIN32,
    ...(targetPid === undefined ? screenBounds(scope) : windowBounds(targetPid, window)),
    `  $maxDim = ${String(safeMaxDim)}`,
    '  $left = $bounds.X; $top = $bounds.Y; $width = $bounds.Width; $height = $bounds.Height',
    `  if ($width -le 0 -or $height -le 0 -or [long]$width * [long]$height -gt ${String(MAX_RAW_SCREENSHOT_PIXELS)})`
      + ' { throw "捕获区域尺寸超过保护上限" }',
    '  $rawBmp = [Drawing.Bitmap]::new($width, $height, [Drawing.Imaging.PixelFormat]::Format24bppRgb)',
    '  $outBmp = $rawBmp',
    '  try {',
    '    $graphics = [Drawing.Graphics]::FromImage($rawBmp)',
    '    try {',
    ...(targetPid === undefined
      ? ['      $graphics.CopyFromScreen($left, $top, 0, 0, $bounds.Size, [Drawing.CopyPixelOperation]::SourceCopy)']
      : CAPTURE_WINDOW),
    '    } finally { $graphics.Dispose() }',
    ...(targetPid !== undefined && window !== undefined ? [
      '    $proc.Refresh()',
      '    if ($proc.MainWindowHandle -ne $hwnd -or $proc.MainWindowTitle.Trim() -cne $identity.title) { throw "已授权窗口已变化" }',
    ] : []),
    '    $crop = [Drawing.Rectangle]::new(0, 0, $width, $height)',
    ...(targetPid === undefined ? [] : VISIBLE_WINDOW_CROP),
    '    $outW = $crop.Width; $outH = $crop.Height',
    '    if ($outW -gt $maxDim -or $outH -gt $maxDim) {',
    '      $scale = [Math]::Min($maxDim / [double]$outW, $maxDim / [double]$outH)',
    '      $outW = [Math]::Max(1, [int][Math]::Round($outW * $scale))',
    '      $outH = [Math]::Max(1, [int][Math]::Round($outH * $scale))',
    '    }',
    '    if ($crop.X -ne 0 -or $crop.Y -ne 0 -or $outW -ne $width -or $outH -ne $height) {',
    '      $outBmp = [Drawing.Bitmap]::new($outW, $outH, [Drawing.Imaging.PixelFormat]::Format24bppRgb)',
    '      $scaledGraphics = [Drawing.Graphics]::FromImage($outBmp)',
    '      try {',
    '        $scaledGraphics.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBilinear',
    '        $destination = [Drawing.Rectangle]::new(0, 0, $outW, $outH)',
    '        $scaledGraphics.DrawImage($rawBmp, $destination, $crop, [Drawing.GraphicsUnit]::Pixel)',
    '      } finally { $scaledGraphics.Dispose() }',
    '    }',
    '    $stream = [IO.MemoryStream]::new()',
    '    try {',
    '      $outBmp.Save($stream, [Drawing.Imaging.ImageFormat]::Png)',
    '      $capLeft = $left + $crop.X; $capTop = $top + $crop.Y',
    '      $shotPayload = @{ ok = $true; width = $outW; height = $outH;',
    '        captureLeft = $capLeft; captureTop = $capTop; cropWidth = $crop.Width; cropHeight = $crop.Height;',
    ...(targetPid === undefined ? [] : ['        pid = [int64]$targetPid; hwnd = [int64]$hwnd.ToInt64();']),
    '        pngBase64 = [Convert]::ToBase64String($stream.ToArray()) }',
    '      $shotPayload | ConvertTo-Json -Compress',
    '    } finally { $stream.Dispose() }',
    '  } finally {',
    '    if (-not [object]::ReferenceEquals($outBmp, $rawBmp)) { $outBmp.Dispose() }',
    '    $rawBmp.Dispose()',
    '  }',
    '} catch {',
    '  @{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress',
    '}',
  ].join('\n')
}

/** Parsed outcome of {@link parsePowerShellScreenshotJson}. */
export type ParsedPowerShellScreenshot =
  | {
    readonly ok: true
    readonly pngBytes: Uint8Array
    readonly width: number
    readonly height: number
    readonly geometry?: CaptureGeometry
  }
  | {
    readonly ok: false
    readonly reason: string
  }

/**
 * Parse and validate Base64 PNG output emitted by {@link buildPowerShellScreenshotQuery}.
 * Rejects non-JSON, error envelopes, oversized dimensions/bytes, or invalid PNG headers without throwing.
 * Attaches {@link CaptureGeometry} when crop/origin fields are present while remaining compatible with legacy payloads.
 * @param stdout - Raw UTF-8 stdout from PowerShell.
 * @param maxDimension - Maximum allowed pixel width or height (default 4096).
 * @returns Validated PNG bytes + dimensions (+ optional geometry), or a structured fallback reason.
 */
export function parsePowerShellScreenshotJson(
  stdout: string,
  maxDimension: number = MAX_SCREENSHOT_DIMENSION,
): ParsedPowerShellScreenshot {
  const trimmed = stdout.trim()
  if (trimmed.length === 0) {
    return { ok: false, reason: '截图子进程返回空输出' }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return { ok: false, reason: '截图子进程输出不是合法 JSON' }
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, reason: '截图输出结构无效' }
  }
  if (parsed.ok === false) {
    const errText = typeof parsed.error === 'string' && parsed.error.trim().length > 0
      ? parsed.error.trim()
      : '当前桌面会话不支持屏幕捕获'
    return { ok: false, reason: errText }
  }
  if (parsed.ok !== true) {
    return { ok: false, reason: '未包含有效的截图状态标记' }
  }

  const width = parsed.width
  const height = parsed.height
  const pngBase64 = parsed.pngBase64
  const safeMax = Math.min(MAX_SCREENSHOT_DIMENSION, Math.max(64, Math.trunc(maxDimension)))

  if (
    typeof width !== 'number'
    || !Number.isInteger(width)
    || width < 1
    || width > safeMax
    || typeof height !== 'number'
    || !Number.isInteger(height)
    || height < 1
    || height > safeMax
  ) {
    return { ok: false, reason: `截图尺寸超出保护范围 (${String(width)}x${String(height)})` }
  }

  if (typeof pngBase64 !== 'string' || pngBase64.trim().length === 0) {
    return { ok: false, reason: '截图 Base64 数据为空' }
  }

  const cleanBase64 = pngBase64.replace(/\s+/gu, '')
  if (!/^[A-Za-z0-9+/]+=*$/u.test(cleanBase64)) {
    return { ok: false, reason: '截图 Base64 编码格式损坏' }
  }

  const decoded = new Uint8Array(Buffer.from(cleanBase64, 'base64'))
  if (decoded.byteLength === 0 || decoded.byteLength > MAX_SCREENSHOT_PNG_BYTES) {
    return { ok: false, reason: `截图 PNG 体积超出上限 (${String(decoded.byteLength)} 字节)` }
  }
  if (!hasPngSignature(decoded)) {
    return { ok: false, reason: '解码数据不是合法的 PNG 图像头' }
  }

  const captureLeft = parsed.captureLeft
  const captureTop = parsed.captureTop
  const cropWidth = parsed.cropWidth
  const cropHeight = parsed.cropHeight
  let geometry: CaptureGeometry | undefined
  if (
    typeof captureLeft === 'number'
    && Number.isSafeInteger(captureLeft)
    && typeof captureTop === 'number'
    && Number.isSafeInteger(captureTop)
    && typeof cropWidth === 'number'
    && Number.isSafeInteger(cropWidth)
    && cropWidth >= 1
    && typeof cropHeight === 'number'
    && Number.isSafeInteger(cropHeight)
    && cropHeight >= 1
  ) {
    const pid = typeof parsed.pid === 'number' && Number.isSafeInteger(parsed.pid) && parsed.pid >= 1
      ? parsed.pid
      : undefined
    const hwnd = typeof parsed.hwnd === 'number' && Number.isSafeInteger(parsed.hwnd) && parsed.hwnd !== 0
      ? parsed.hwnd
      : undefined
    const capturedAt = typeof parsed.capturedAt === 'string' && parsed.capturedAt.trim().length > 0
      ? parsed.capturedAt.trim()
      : new Date().toISOString()
    geometry = {
      captureLeft,
      captureTop,
      cropWidth,
      cropHeight,
      outputWidth: width,
      outputHeight: height,
      capturedAt,
      ...(pid === undefined ? {} : { pid }),
      ...(hwnd === undefined ? {} : { hwnd }),
    }
  }

  return {
    ok: true,
    pngBytes: decoded,
    width,
    height,
    ...(geometry === undefined ? {} : { geometry }),
  }
}

/**
 * Parse `ConvertTo-Json -Compress` output (empty string, single object, or array) into validated {@link ObservedWindow} entries.
 * @param stdout - Raw UTF-8 stdout returned by PowerShell.
 * @returns Validated visible windows with non-empty titles.
 */
export function parsePowerShellWindowsJson(stdout: string): ObservedWindow[] {
  const trimmed = stdout.trim()
  if (trimmed.length === 0) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch (error: unknown) {
    throw new ObservationError('BACKEND_FAILED', 'observation: 无法解析本地窗口列表 JSON 输出', { cause: error })
  }
  const rows = Array.isArray(parsed) ? parsed : isPlainObject(parsed) ? [parsed] : []
  const windows: ObservedWindow[] = []
  for (const row of rows) {
    if (!isPlainObject(row)) continue
    const id = row.Id
    const processName = row.ProcessName
    const title = row.MainWindowTitle
    if (
      typeof id === 'number'
      && Number.isSafeInteger(id)
      && typeof processName === 'string'
      && typeof title === 'string'
      && title.trim().length > 0
    ) {
      windows.push({
        id,
        processName: processName.trim(),
        title: title.trim(),
      })
    }
  }
  return windows
}

/**
 * Parse raw JSON emitted by `op: 'sense'` into a {@link RawForegroundSenseSample}.
 * @param stdout - Raw JSON stdout from `Invoke-AvenloSense`.
 * @returns Validated sample or `null` when malformed.
 */
export function parsePowerShellSenseJson(stdout: string): RawForegroundSenseSample | null {
  const trimmed = stdout.trim()
  if (trimmed.length === 0) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (!isPlainObject(parsed) || parsed.ok !== true) return null
  const pid = typeof parsed.pid === 'number' && Number.isFinite(parsed.pid) && parsed.pid >= 0
    ? Math.trunc(parsed.pid)
    : 0
  const processName = typeof parsed.processName === 'string' ? sanitizeUiText(parsed.processName, 80) : ''
  const title = typeof parsed.title === 'string' ? sanitizeUiText(parsed.title, 160) : ''
  const idleMs = typeof parsed.idleMs === 'number' && Number.isFinite(parsed.idleMs) && parsed.idleMs >= 0
    ? Math.trunc(parsed.idleMs)
    : 0
  const displayAffinity = typeof parsed.displayAffinity === 'number' && Number.isFinite(parsed.displayAffinity)
    ? Math.trunc(parsed.displayAffinity)
    : 0
  const notificationState = typeof parsed.notificationState === 'number' && Number.isFinite(parsed.notificationState)
    ? Math.trunc(parsed.notificationState)
    : 5
  return {
    pid,
    processName,
    title,
    idleMs,
    displayAffinity,
    notificationState,
  }
}

/**
 * Parse raw JSON emitted by `op: 'watch_thumb'` into a {@link RawWatchThumbnailSample}.
 * @param stdout - Raw JSON stdout from `Invoke-AvenloWatchThumb`.
 * @param fallbackTarget - Consented target label associated with this probe.
 * @returns Decoded `64x36` luma array (+ optional PNG bytes) or `null` when invalid.
 */
export function parsePowerShellWatchThumbJson(
  stdout: string,
  fallbackTarget = 'screen',
): RawWatchThumbnailSample | null {
  const trimmed = stdout.trim()
  if (trimmed.length === 0) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (!isPlainObject(parsed) || parsed.ok !== true || typeof parsed.lumaBase64 !== 'string') {
    return null
  }
  const lumaBytes = new Uint8Array(Buffer.from(parsed.lumaBase64.replace(/\s+/gu, ''), 'base64'))
  if (lumaBytes.byteLength !== 64 * 36) return null
  if (typeof parsed.pngBase64 === 'string' && parsed.pngBase64.trim().length > 0) {
    const pngBytes = new Uint8Array(Buffer.from(parsed.pngBase64.replace(/\s+/gu, ''), 'base64'))
    if (pngBytes.byteLength > 0 && pngBytes.byteLength <= MAX_SCREENSHOT_PNG_BYTES && hasPngSignature(pngBytes)) {
      const width = typeof parsed.width === 'number' && Number.isInteger(parsed.width) && parsed.width > 0
        ? parsed.width
        : 1280
      const height = typeof parsed.height === 'number' && Number.isInteger(parsed.height) && parsed.height > 0
        ? parsed.height
        : 720
      return {
        target: fallbackTarget,
        luma64x36: lumaBytes,
        pngBytes,
        width,
        height,
      }
    }
  }
  return {
    target: fallbackTarget,
    luma64x36: lumaBytes,
  }
}
