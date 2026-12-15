import { execFile, spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const FIXTURE_DIR = dirname(fileURLToPath(import.meta.url))

export interface SyntheticRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface SyntheticScreenInfo {
  readonly deviceName: string
  readonly primary: boolean
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface SyntheticGuiRangeInfo {
  readonly ready: true
  readonly kind: 'win32' | 'electron'
  readonly pid: number
  readonly primaryHwnd: string
  readonly secondaryHwnd: string
  readonly primaryTitle: string
  readonly secondaryTitle: string
  readonly displayCount: number
  readonly hasSecondaryDisplay: boolean
  readonly screens: readonly SyntheticScreenInfo[]
  readonly primaryBounds: SyntheticRect
  readonly secondaryBounds: SyntheticRect
  readonly canvasBounds?: SyntheticRect
  readonly confirmBounds?: SyntheticRect
  readonly deepDepth: number
  readonly deepLeafCount: number
}

export interface SyntheticGuiRangeHandle {
  readonly info: SyntheticGuiRangeInfo
  close(): Promise<void>
}

export interface CuaWindowElementLike {
  readonly elementIndex: bigint
  readonly role: string
  readonly depth: number
  readonly elementToken?: string
  readonly label?: string
  readonly value?: string
  readonly inWebContent?: boolean
  readonly actions?: readonly string[]
  readonly frame?: {
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
  }
}

export interface CuaWindowInfoLike {
  readonly windowId: bigint
  readonly pid?: number
  readonly appName: string
  readonly title: string
  readonly bounds: SyntheticRect
  readonly isOnScreen: boolean
  readonly zIndex?: bigint
}

export interface CuaWindowStateLike {
  readonly pid: number
  readonly windowId: bigint
  readonly snapshotId?: string
  readonly windowTitle?: string
  readonly elements?: readonly CuaWindowElementLike[]
  readonly elementCount?: bigint
  readonly totalElementCount?: bigint
  readonly returnedElementCount?: bigint
  readonly truncated?: boolean
  readonly truncationReason?: string
  readonly screenshotWidth?: number
  readonly screenshotHeight?: number
  readonly images: ReadonlyArray<{ readonly mimeType: string; readonly dataBase64: string }>
  readonly windowBounds?: SyntheticRect
}

export interface CuaActionResultLike {
  readonly effect: number
  readonly route: number
  readonly delivery?: { readonly mode: number; readonly deliveredCount?: number }
  readonly escalation?: { readonly target: number; readonly reason: number }
}

export interface CuaToolResultLike {
  readonly text: string
  readonly rawJson: string
  readonly isError: boolean
}

export interface CuaDriverLike {
  isAvailable(): boolean
  metadata(): Promise<{ readonly driverVersion: string; readonly contractVersion: string }>
  listToolsJson(): Promise<string>
  listWindows(input: { readonly pid?: number; readonly onScreenOnly?: boolean }): Promise<{
    readonly windows: readonly CuaWindowInfoLike[]
  }>
  getWindowState(input: {
    readonly pid: number
    readonly windowId: bigint
    readonly query?: string
    readonly includeAccessibilityTree?: boolean
    readonly includeScreenshot?: boolean
    readonly maxElements?: number
    readonly maxDepth?: number
    readonly maxDimension?: number
  }): Promise<CuaWindowStateLike>
  click(input: {
    readonly target: unknown
    readonly position: unknown
    readonly deliveryMode: number
  }): Promise<CuaActionResultLike>
  typeText(input: {
    readonly text: string
    readonly target?: unknown
  }): Promise<CuaToolResultLike>
  callTool(name: string, argumentsJson: string): Promise<{ readonly rawJson: string }>
  shutdown(): Promise<void>
  uniffiDestroy(): void
}

export interface CuaDriverModuleLike {
  readonly CuaDriver: {
    create(options: undefined): CuaDriverLike
  }
  readonly ActionTarget: {
    readonly Window: {
      new (inner: { readonly pid: number; readonly windowId: bigint }): unknown
    }
  }
  readonly ClickPosition: {
    readonly Element: {
      new (inner: { readonly elementToken: string }): unknown
    }
    readonly Coordinates: {
      new (inner: { readonly x: number; readonly y: number }): unknown
    }
  }
  readonly InputDeliveryMode: {
    readonly Background: number
    readonly Foreground: number
  }
}

export interface OcrWordBox {
  readonly text: string
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface OcrRecognitionResult {
  readonly engine: 'windows_media_ocr'
  readonly elapsedMs: number
  readonly fullText: string
  readonly lines: readonly string[]
  readonly words: readonly OcrWordBox[]
}

function findRepoRoot(startDir: string): string {
  let cursor = resolve(startDir)
  while (true) {
    if (existsSync(join(cursor, 'pnpm-workspace.yaml'))) {
      return cursor
    }
    const parent = dirname(cursor)
    if (parent === cursor) {
      return resolve(startDir)
    }
    cursor = parent
  }
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return (typeof value === 'object' || typeof value === 'function') && value !== null
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isRect(value: unknown): value is SyntheticRect {
  return isPlainRecord(value)
    && typeof value.x === 'number'
    && typeof value.y === 'number'
    && typeof value.width === 'number'
    && typeof value.height === 'number'
}

function parseReadyHandshake(value: unknown): SyntheticGuiRangeInfo | undefined {
  if (!isPlainRecord(value) || value.ready !== true) return undefined
  if (
    (value.kind !== 'win32' && value.kind !== 'electron')
    || typeof value.pid !== 'number'
    || typeof value.primaryHwnd !== 'string'
    || typeof value.secondaryHwnd !== 'string'
    || typeof value.primaryTitle !== 'string'
    || typeof value.secondaryTitle !== 'string'
    || typeof value.displayCount !== 'number'
    || typeof value.hasSecondaryDisplay !== 'boolean'
    || !Array.isArray(value.screens)
    || !isRect(value.primaryBounds)
    || !isRect(value.secondaryBounds)
    || typeof value.deepDepth !== 'number'
    || typeof value.deepLeafCount !== 'number'
  ) {
    return undefined
  }
  const screens: SyntheticScreenInfo[] = []
  for (const item of value.screens) {
    if (
      !isPlainRecord(item)
      || typeof item.deviceName !== 'string'
      || typeof item.primary !== 'boolean'
      || typeof item.x !== 'number'
      || typeof item.y !== 'number'
      || typeof item.width !== 'number'
      || typeof item.height !== 'number'
    ) {
      return undefined
    }
    screens.push({
      deviceName: item.deviceName,
      primary: item.primary,
      x: item.x,
      y: item.y,
      width: item.width,
      height: item.height,
    })
  }
  return {
    ready: true,
    kind: value.kind,
    pid: value.pid,
    primaryHwnd: value.primaryHwnd,
    secondaryHwnd: value.secondaryHwnd,
    primaryTitle: value.primaryTitle,
    secondaryTitle: value.secondaryTitle,
    displayCount: value.displayCount,
    hasSecondaryDisplay: value.hasSecondaryDisplay,
    screens,
    primaryBounds: value.primaryBounds,
    secondaryBounds: value.secondaryBounds,
    ...(isRect(value.canvasBounds) ? { canvasBounds: value.canvasBounds } : {}),
    ...(isRect(value.confirmBounds) ? { confirmBounds: value.confirmBounds } : {}),
    deepDepth: value.deepDepth,
    deepLeafCount: value.deepLeafCount,
  }
}

function isCuaDriverModuleLike(mod: unknown): mod is CuaDriverModuleLike {
  if (!isObjectRecord(mod)) return false
  const driver = Reflect.get(mod, 'CuaDriver')
  const actionTarget = Reflect.get(mod, 'ActionTarget')
  const clickPos = Reflect.get(mod, 'ClickPosition')
  const deliveryMode = Reflect.get(mod, 'InputDeliveryMode')
  return isObjectRecord(driver)
    && typeof Reflect.get(driver, 'create') === 'function'
    && isObjectRecord(actionTarget)
    && isObjectRecord(clickPos)
    && isObjectRecord(deliveryMode)
}

export async function loadCuaDriverFromWorkspace(
  startDir: string = FIXTURE_DIR,
): Promise<CuaDriverModuleLike> {
  try {
    const direct: unknown = await import('@trycua/cua-driver')
    if (isCuaDriverModuleLike(direct)) {
      return direct
    }
  } catch {
    // Fall back to upward pnpm virtual-store lookup below when not linked at package level.
  }

  let cursor = resolve(startDir)
  while (true) {
    const pnpmDir = join(cursor, 'node_modules', '.pnpm')
    if (existsSync(pnpmDir)) {
      const entries = readdirSync(pnpmDir)
      const matched = entries.find(entry => /^@trycua\+cua-driver@0\.28\.0/u.test(entry))
      if (matched !== undefined) {
        const entryFile = join(pnpmDir, matched, 'node_modules', '@trycua', 'cua-driver', 'dist', 'index.js')
        if (existsSync(entryFile)) {
          const loaded: unknown = await import(pathToFileURL(entryFile).href)
          if (isCuaDriverModuleLike(loaded)) {
            return loaded
          }
        }
      }
    }
    if (existsSync(join(cursor, 'pnpm-workspace.yaml'))) {
      break
    }
    const parent = dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }

  throw new Error('Unable to resolve @trycua/cua-driver@0.28.0 from workspace node_modules/.pnpm')
}

export function resolveElectronBinary(startDir: string = FIXTURE_DIR): string {
  const repoRoot = findRepoRoot(startDir)
  const directBin = join(repoRoot, 'node_modules', 'electron', 'dist', 'electron.exe')
  if (existsSync(directBin)) return directBin

  const pnpmDir = join(repoRoot, 'node_modules', '.pnpm')
  if (existsSync(pnpmDir)) {
    const entries = readdirSync(pnpmDir).filter(entry => entry.startsWith('electron@'))
    for (const entry of entries) {
      const candidate = join(pnpmDir, entry, 'node_modules', 'electron', 'dist', 'electron.exe')
      if (existsSync(candidate)) {
        return candidate
      }
    }
  }
  throw new Error('Unable to locate electron.exe in workspace node_modules')
}

async function terminateProcessTree(pid: number): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return
  if (process.platform === 'win32') {
    await execFileAsync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      timeout: 5000,
    }).catch(() => undefined)
    return
  }
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // Process already exited.
  }
}

function waitForReadyHandshake(
  child: ReturnType<typeof spawn>,
  timeoutMs: number,
  label: string,
): Promise<SyntheticGuiRangeInfo> {
  return new Promise<SyntheticGuiRangeInfo>((resolveReady, rejectReady) => {
    let settled = false
    let stdoutBuf = ''
    let stderrBuf = ''

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      rejectReady(new Error(`${label} timed out waiting for READY handshake after ${String(timeoutMs)}ms. stderr=${stderrBuf}`))
    }, timeoutMs)

    const finishError = (err: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      rejectReady(err)
    }

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      if (settled) return
      stdoutBuf += chunk
      const lines = stdoutBuf.split(/\r?\n/u)
      stdoutBuf = lines.pop() ?? ''
      for (const rawLine of lines) {
        const line = rawLine.trim()
        if (!line.startsWith('{')) continue
        try {
          const parsed: unknown = JSON.parse(line)
          const handshake = parseReadyHandshake(parsed)
          if (handshake !== undefined) {
            settled = true
            clearTimeout(timer)
            resolveReady(handshake)
            return
          }
        } catch {
          // Ignore non-JSON diagnostic lines.
        }
      }
    })

    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      stderrBuf += chunk
    })

    child.once('error', (err) => {
      finishError(err instanceof Error ? err : new Error(String(err)))
    })
    child.once('exit', (code, signal) => {
      finishError(new Error(`${label} exited before READY (code=${String(code)}, signal=${String(signal)}). stderr=${stderrBuf}`))
    })
  })
}

async function launchChildRange(
  command: string,
  args: readonly string[],
  timeoutMs: number,
  label: string,
  options: {
    readonly envOverrides?: Readonly<Record<string, string | undefined>>
    readonly gracefulQuit?: boolean
  } = {},
): Promise<SyntheticGuiRangeHandle> {
  const childEnv: NodeJS.ProcessEnv = { ...process.env }
  if (options.envOverrides !== undefined) {
    const filteredEntries = Object.entries(childEnv).filter(([key]) => {
      return !Object.prototype.hasOwnProperty.call(options.envOverrides, key)
    })
    for (const key of Object.keys(childEnv)) {
      Reflect.deleteProperty(childEnv, key)
    }
    for (const [key, val] of filteredEntries) {
      if (val !== undefined) childEnv[key] = val
    }
    for (const [key, val] of Object.entries(options.envOverrides)) {
      if (val !== undefined) childEnv[key] = val
    }
  }
  const child = spawn(command, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: false,
    env: childEnv,
  })

  let info: SyntheticGuiRangeInfo
  try {
    info = await waitForReadyHandshake(child, timeoutMs, label)
  } catch (error) {
    if (child.pid !== undefined) {
      await terminateProcessTree(child.pid)
    }
    throw error
  }

  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    if (options.gracefulQuit !== false) {
      try {
        if (!child.killed && child.stdin?.writable) {
          child.stdin.write('QUIT\n')
          child.stdin.end()
        }
      } catch {
        // Ignore broken stdin pipe during teardown.
      }
      await new Promise<void>((resolveWait) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolveWait()
          return
        }
        const killTimer = setTimeout(() => {
          if (child.pid !== undefined) {
            void terminateProcessTree(child.pid).finally(resolveWait)
          } else {
            resolveWait()
          }
        }, 1500)
        child.once('exit', () => {
          clearTimeout(killTimer)
          resolveWait()
        })
      })
    }
    if (child.pid !== undefined && child.exitCode === null) {
      await terminateProcessTree(child.pid)
    }
  }

  return { info, close }
}

export function launchWin32SyntheticRange(timeoutMs = 15_000): Promise<SyntheticGuiRangeHandle> {
  const scriptPath = join(FIXTURE_DIR, 'win32-range.ps1')
  return launchChildRange(
    'powershell.exe',
    ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
    timeoutMs,
    'Win32 synthetic GUI range',
    { gracefulQuit: false },
  )
}

export function launchElectronSyntheticRange(timeoutMs = 15_000): Promise<SyntheticGuiRangeHandle> {
  const electronExe = resolveElectronBinary()
  const entryCjs = join(FIXTURE_DIR, 'electron-range.cjs')
  return launchChildRange(
    electronExe,
    ['--force-renderer-accessibility', '--no-sandbox', entryCjs],
    timeoutMs,
    'Electron synthetic GUI range',
    { envOverrides: { ELECTRON_RUN_AS_NODE: undefined }, gracefulQuit: true },
  )
}

export async function runInMemoryWindowsMediaOcr(pngBytes: Uint8Array): Promise<OcrRecognitionResult> {
  const started = performance.now()
  const base64Png = Buffer.from(pngBytes).toString('base64')
  const psScript = [
    '$ErrorActionPreference = "Stop"',
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Runtime.WindowsRuntime',
    '$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq \'AsTask\' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq \'IAsyncOperation`1\' })[0]',
    'function AwaitWinRt($op, $type) { $m = $asTaskGeneric.MakeGenericMethod($type); $t = $m.Invoke($null, @($op)); $t.Wait(-1) | Out-Null; $t.Result }',
    '[Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null',
    '[Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime] | Out-Null',
    '[Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType=WindowsRuntime] | Out-Null',
    '[Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime] | Out-Null',
    '$b64 = [Console]::In.ReadToEnd().Trim()',
    '$bytes = [Convert]::FromBase64String($b64)',
    '$ras = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream',
    '$dw = New-Object Windows.Storage.Streams.DataWriter($ras)',
    '$dw.WriteBytes($bytes)',
    '$null = $dw.StoreAsync()',
    'Start-Sleep -Milliseconds 15',
    '$dw.DetachStream() | Out-Null',
    '$ras.Seek(0)',
    '$dec = AwaitWinRt ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($ras)) ([Windows.Graphics.Imaging.BitmapDecoder])',
    '$sbmp = AwaitWinRt ($dec.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])',
    '$lang = New-Object Windows.Globalization.Language("zh-Hans-CN")',
    '$eng = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)',
    'if ($null -eq $eng) { $eng = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }',
    '$res = AwaitWinRt ($eng.RecognizeAsync($sbmp)) ([Windows.Media.Ocr.OcrResult])',
    '$lines = @()',
    '$words = @()',
    'foreach ($line in $res.Lines) {',
    '  $lines += $line.Text',
    '  foreach ($w in $line.Words) {',
    '    $words += @{ text = $w.Text; x = [Math]::Round($w.BoundingRect.X); y = [Math]::Round($w.BoundingRect.Y); width = [Math]::Round($w.BoundingRect.Width); height = [Math]::Round($w.BoundingRect.Height) }',
    '  }',
    '}',
    '@{ fullText = $res.Text; lines = $lines; words = $words } | ConvertTo-Json -Compress -Depth 4',
  ].join('\n')
  const encodedCommand = Buffer.from(psScript, 'utf16le').toString('base64')

  const result = await new Promise<string>((resolveOut, rejectOut) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-EncodedCommand', encodedCommand], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let out = ''
    let err = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => { out += chunk })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => { err += chunk })
    child.once('error', rejectOut)
    child.once('exit', (code) => {
      if (code === 0) resolveOut(out.trim())
      else rejectOut(new Error(`Windows.Media.Ocr exited with ${String(code)}: ${err}`))
    })
    child.stdin.on('error', () => undefined)
    child.stdin.write(base64Png)
    child.stdin.end()
  })

  const parsed = JSON.parse(result) as {
    readonly fullText: string
    readonly lines: readonly string[]
    readonly words: readonly OcrWordBox[]
  }
  return {
    engine: 'windows_media_ocr',
    elapsedMs: Math.round((performance.now() - started) * 100) / 100,
    fullText: parsed.fullText,
    lines: parsed.lines,
    words: parsed.words,
  }
}
