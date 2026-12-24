/**
 * Platform-specific local QQ NT installation and running process probes used by `NapCatProvisioner`.
 *
 * @module packages/avenlo/qq/src/napcat-qq-detect.ts
 */

import { existsSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import type { LoggerLike } from './types.ts'
import type { RunExecFn } from './napcat-installer.ts'
import {
  asValidPort,
  commonQQPathsWindows,
  errorMessageOf,
  isNapcatProcessMetadata,
  looksLikeQrPng,
  parseCimProcessDetailJson,
  parseCimProcessJson,
  parseRegValues,
  QQ_REG_KEYS,
  qqExeFromRegistryValues,
  samePath,
  scrubSensitiveLine,
} from './napcat-provisioner-helpers.ts'

/** Detected local QQ NT installation and running process snapshot. */
export interface DetectedQqInfo {
  readonly installed: boolean
  readonly path: string
  readonly version: string
  readonly running: boolean | null
  readonly anyRunning: boolean
  readonly pathKnown: boolean
  readonly processesKnown: boolean
  readonly processes: ReadonlyArray<{ readonly pid: number; readonly path: string }>
  readonly note: string
  readonly platform: string
}

async function probeQQProcessesWindows(runExec: RunExecFn): Promise<{
  readonly known: boolean
  readonly processes: ReadonlyArray<{ readonly pid: number; readonly path: string }>
  readonly anyRunning: boolean
}> {
  const script = "$ErrorActionPreference='SilentlyContinue';"
    + " Get-CimInstance Win32_Process -Filter \"Name='QQ.exe'\""
    + ' | Select-Object ProcessId,ExecutablePath | ConvertTo-Json -Compress'
  const ps = await runExec(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    15_000,
  )
  if (!ps.error) {
    const parsed = parseCimProcessJson(ps.stdout)
    if (parsed) return { known: true, processes: parsed, anyRunning: parsed.length > 0 }
  }
  const tl = await runExec('tasklist.exe', ['/FI', 'IMAGENAME eq QQ.exe', '/FO', 'CSV', '/NH'], 8_000)
  const anyRunning = !tl.error && tl.stdout.split(/\r?\n/u).some(line => /^"QQ\.exe"/iu.test(line.trim()))
  return { known: false, processes: [], anyRunning }
}

/**
 * Probe local QQ NT installation and active `QQ.exe` processes on Windows.
 * @param runExec - Command executor.
 * @param qqCommonPaths - Optional override list of candidate `QQ.exe` paths.
 * @returns Detected QQ NT metadata.
 */
export async function detectQQWindows(
  runExec: RunExecFn,
  qqCommonPaths: readonly string[] | null,
): Promise<DetectedQqInfo> {
  const found: Array<{ readonly path: string; readonly version: string; readonly installed: boolean }> = []
  for (const key of QQ_REG_KEYS) {
    const { error, stdout } = await runExec('reg.exe', ['query', key], 8_000)
    if (error || !stdout) continue
    const vals = parseRegValues(stdout)
    const candidate = qqExeFromRegistryValues(vals)
    if (candidate && !found.some(item => samePath(item.path, candidate, 'win32'))) {
      found.push({ path: candidate, version: vals.DisplayVersion ?? '', installed: existsSync(candidate) })
    }
  }
  for (const candidate of qqCommonPaths ?? commonQQPathsWindows()) {
    if (!candidate || !existsSync(candidate) || found.some(item => samePath(item.path, candidate, 'win32'))) continue
    found.push({ path: candidate, version: '', installed: true })
  }
  const chosen = found.find(i => i.installed) ?? found[0] ?? null
  const probe = await probeQQProcessesWindows(runExec)
  let running: boolean | null = null
  if (probe.known) {
    if (probe.processes.length === 0) running = false
    else if (chosen?.path) running = probe.processes.some(p => p.path && samePath(p.path, chosen.path, 'win32'))
    else running = true
  }
  return {
    installed: Boolean(chosen?.installed),
    path: chosen?.path ?? '',
    version: chosen?.version ?? '',
    running,
    anyRunning: probe.anyRunning,
    pathKnown: Boolean(chosen?.path),
    processesKnown: probe.known,
    processes: probe.processes,
    note: chosen ? '' : '注册表与常见路径均未检测到 QQ NT',
    platform: 'win32',
  }
}

/**
 * Probe local QQ installation and running state on macOS/Linux.
 * @param platform - Target non-Windows platform identifier.
 * @param runExec - Command executor.
 * @param qqCommonPaths - Optional override list of candidate QQ binary paths.
 * @returns Detected QQ metadata.
 */
export async function detectQQUnix(
  platform: string,
  runExec: RunExecFn,
  qqCommonPaths: readonly string[] | null,
): Promise<DetectedQqInfo> {
  const candidates = qqCommonPaths ?? (platform === 'darwin'
    ? ['/Applications/QQ.app/Contents/MacOS/QQ']
    : ['/opt/QQ/qq', '/opt/QQ/qq-bin', '/usr/bin/qq'])
  const found = candidates.find(c => existsSync(c)) ?? ''
  const probeArgs = platform === 'darwin' ? ['-x', 'QQ'] : ['-f', '/opt/QQ']
  const res = await runExec('pgrep', probeArgs, 5_000)
  return {
    installed: Boolean(found),
    path: found,
    version: '',
    running: null,
    anyRunning: !res.error && res.stdout.trim().length > 0,
    pathKnown: Boolean(found),
    processesKnown: false,
    processes: [],
    note: '托管自动安装仅支持 Windows，请使用外部 NapCat 模式',
    platform,
  }
}

/** Verify via Windows WMI that `pid` is an authentic managed NapCat process under `managedDir`. */
export async function isVerifiedNapcatProcessPid(
  runExec: RunExecFn,
  pid: number,
  managedDir: string,
): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false
  const script = "$ErrorActionPreference='SilentlyContinue';"
    + ` Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"`
    + ' | Select-Object ProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress'
  const ps = await runExec(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    10_000,
  )
  if (ps.error || !ps.stdout.trim()) return false
  const rows = parseCimProcessDetailJson(ps.stdout)
  if (!rows || rows.length === 0) return false
  const matched = rows.find(row => row.pid === pid) ?? rows[0]
  return matched ? isNapcatProcessMetadata(matched, managedDir) : false
}

/** Locate the first non-self PID listening on TCP `port` via `netstat.exe -ano -p tcp`. */
export async function findListeningPidOnPort(runExec: RunExecFn, port: number): Promise<number> {
  const res = await runExec('netstat.exe', ['-ano', '-p', 'tcp'], 10_000, 16 * 1024 * 1024)
  if (res.error) return 0
  const re = new RegExp(`[.:]${port}\\s+\\S+\\s+LISTENING\\s+(\\d+)`, 'iu')
  for (const line of res.stdout.split(/\r?\n/u)) {
    const m = re.exec(line)
    const pid = m?.[1] ? Number(m[1]) : 0
    if (pid > 0 && pid !== process.pid) return pid
  }
  return 0
}

/** Read a valid cached `qrcode.png` from a managed NapCat directory as a `data:image/png;base64,...` URI. */
export function readManagedQrPngFile(managedDir: string, minMtimeMs = 0): string | null {
  if (!managedDir) return null
  for (const file of [join(managedDir, 'cache', 'qrcode.png'), join(managedDir, 'napcat', 'cache', 'qrcode.png')]) {
    let buf: Buffer
    try {
      if (!existsSync(file)) continue
      buf = readFileSync(file)
    } catch { continue }
    if (!looksLikeQrPng(buf, 100)) continue
    if (minMtimeMs > 0) {
      let mtimeMs = 0
      try { mtimeMs = statSync(file).mtimeMs } catch { continue }
      if (mtimeMs < minMtimeMs) continue
    }
    return `data:image/png;base64,${buf.toString('base64')}`
  }
  return null
}

/** Remove stale cached `qrcode.png` files inside a managed NapCat directory. */
export function clearManagedQrPngFiles(managedDir: string, log?: LoggerLike): void {
  if (!managedDir) return
  for (const file of [join(managedDir, 'cache', 'qrcode.png'), join(managedDir, 'napcat', 'cache', 'qrcode.png')]) {
    try {
      if (existsSync(file)) unlinkSync(file)
    } catch (err) {
      log?.warn?.(`[avenlo-qq/napcat] failed to clear stale QR PNG: ${errorMessageOf(err)}`)
    }
  }
}

/** Mutable child stdout/stderr parse targets updated while NapCat starts. */
export interface NapcatChildParseState {
  observedPort: number
  observedQrUrl: string
  startupHint: string
}

function parsePortFromBannerUrl(rawUrl: string): number {
  try { return asValidPort(new URL(rawUrl).port) ?? 0 } catch { return 0 }
}

/** Parse one stdout/stderr line from managed NapCat launcher, updating scrubbed log tail and startup hints. */
export function consumeNapcatOutputLine(
  raw: string,
  state: NapcatChildParseState,
  logTail: string[],
  onSignal?: () => void,
): void {
  const trimmed = raw.trim()
  if (!trimmed) return
  const qrMatch = /二维码解码URL[:：]\s*(\S+)/iu.exec(raw)
  if (qrMatch?.[1]) {
    const qrUrl = qrMatch[1].trim()
    if (/^https?:\/\//iu.test(qrUrl)) state.observedQrUrl = qrUrl
    logTail.push('二维码解码URL: ***')
    if (logTail.length > 60) logTail.shift()
    return
  }
  logTail.push(scrubSensitiveLine(trimmed))
  if (logTail.length > 60) logTail.shift()
  const webuiMatch = /WebUi User Panel Url:\s*(https?:\/\/\S+)/iu.exec(raw)
  if (webuiMatch?.[1]) {
    const parsedPort = parsePortFromBannerUrl(webuiMatch[1])
    if (parsedPort > 0) { state.observedPort = parsedPort; onSignal?.() }
  } else if (/QQ installation was not found/iu.test(raw)) {
    state.startupHint = '启动器在注册表中未找到 QQ，请安装 QQ NT 或改用内置 QQ 的 Node 包'
    onSignal?.()
  } else if (/access is denied|拒绝访问|管理员权限/iu.test(raw)) {
    state.startupHint = '启动器需要管理员权限（UAC）'
    onSignal?.()
  }
}
