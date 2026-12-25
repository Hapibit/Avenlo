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
  isNapcatProcessMetadata,
  isPortOpen,
  looksLikeQrPng,
  parseCimProcessDetailJson,
  parseCimProcessJson,
  parseRegValues,
  QQ_REG_KEYS,
  qqExeFromRegistryValues,
  scrubSensitiveLine,
  waitPortClosed,
} from './napcat-provisioner-helpers.ts'
import { errorMessageOf, samePath } from './qq-shared-utils.ts'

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

/** Collect deduplicated valid TCP ports from candidate port values. */
export function collectUniqueValidPorts(candidates: readonly unknown[]): number[] {
  const ports: number[] = []
  for (const raw of candidates) {
    const valid = asValidPort(raw)
    if (valid !== null && !ports.includes(valid)) ports.push(valid)
  }
  return ports
}

/** Locate and terminate WMI-verified managed NapCat listeners across candidate WebUI ports. */
export async function stopVerifiedNapcatOnPorts(opts: {
  readonly runExec: RunExecFn
  readonly ports: readonly number[]
  readonly managedDir: string
  readonly initialStopped: boolean
  readonly log?: LoggerLike | undefined
}): Promise<{ readonly stopped: boolean; readonly killFailed: boolean }> {
  let stopped = opts.initialStopped
  let killFailed = false
  const killedPids = new Set<number>()
  for (const port of opts.ports) {
    const shouldInspect = !stopped || await isPortOpen(port, { timeoutMs: 250 })
    if (!shouldInspect) continue
    const ownerPid = await findListeningPidOnPort(opts.runExec, port)
    if (ownerPid <= 0 || ownerPid === process.pid || killedPids.has(ownerPid)) continue
    const verified = await isVerifiedNapcatProcessPid(opts.runExec, ownerPid, opts.managedDir)
    if (verified) {
      killedPids.add(ownerPid)
      const res = await opts.runExec('taskkill.exe', ['/PID', String(ownerPid), '/T', '/F'], 15_000)
      if (res.error) killFailed = true
      else stopped = true
    } else {
      opts.log?.warn?.(`[avenlo-qq/napcat] skipped port-based taskkill for unverified PID ${ownerPid} on port ${port}`)
    }
  }
  return { stopped, killFailed }
}

/** Verify all candidate WebUI ports are closed, returning the first port still listening or `null`. */
export async function findRemainingOpenPort(
  ports: readonly number[],
  stopped: boolean,
  timeoutMs: number,
): Promise<number | null> {
  const started = Date.now()
  for (const port of ports) {
    const remaining = Math.max(100, timeoutMs - (Date.now() - started))
    const closed = stopped
      ? await waitPortClosed(port, remaining)
      : !(await isPortOpen(port, { timeoutMs: 400 }))
    if (!closed) return port
  }
  return null
}

/** Poll candidate WebUI port (and any stdout-observed port) until ready, aborted, crashed, or deadline expires. */
export async function waitForNapcatPortReady(opts: {
  readonly webuiPort: number
  readonly waitMs: number
  readonly now: () => number
  readonly signal: AbortSignal
  readonly childState: {
    readonly spawnError: string
    readonly observedPort: number
    readonly exited: boolean
    readonly exitCode: number | null
    readonly exitSignal: NodeJS.Signals | null
    readonly startupHint: string
  }
  readonly waitTick: (ms: number) => Promise<void>
}): Promise<{ readonly ready: boolean; readonly actualPort: number }> {
  const isAborted = (): boolean => opts.signal.aborted
  const deadline = opts.now() + opts.waitMs
  while (opts.now() < deadline) {
    if (isAborted() || opts.childState.spawnError) break
    if (await isPortOpen(opts.webuiPort, { timeoutMs: 250 })) {
      if (isAborted()) break
      return { ready: true, actualPort: opts.webuiPort }
    }
    const obs = opts.childState.observedPort
    if (obs > 0 && obs !== opts.webuiPort && await isPortOpen(obs, { timeoutMs: 250 })) {
      if (isAborted()) break
      return { ready: true, actualPort: obs }
    }
    if (isAborted()) break
    if (opts.childState.exited) {
      const cleanZeroExit = opts.childState.exitCode === 0
        && opts.childState.exitSignal === null
        && !opts.childState.startupHint
      if (!cleanZeroExit) break
      await opts.waitTick(Math.min(300, Math.max(1, deadline - opts.now())))
      continue
    }
    await opts.waitTick(Math.min(800, Math.max(1, deadline - opts.now())))
  }
  return { ready: false, actualPort: opts.webuiPort }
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

/** Format a human-readable start failure message from child lifecycle and parsed stdout hints. */
export function formatNapcatStartFailure(
  childState: {
    readonly spawnError: string
    readonly startupHint: string
    readonly exitCode: number | null
    readonly exitSignal: NodeJS.Signals | null
    readonly exited: boolean
  },
  webuiPort: number,
  assetKind: 'shell' | 'node',
): string {
  if (childState.spawnError) return `NapCat 启动失败：${childState.spawnError}`
  if (childState.startupHint) return `NapCat 启动失败：${childState.startupHint}`
  if (childState.exitCode !== null) return `NapCat 启动器已退出（code=${childState.exitCode}）`
  if (childState.exitSignal) return `NapCat 启动器被终止（${childState.exitSignal}）`
  if (!childState.exited && assetKind === 'shell') {
    return `等待 WebUI 端口 ${webuiPort} 超时：本机 QQ 已拉起但 NapCat 注入未生效（可能是当前 QQ 版本不兼容或被安全软件拦截），建议切换为「免注入独立版」`
  }
  return `等待 WebUI 端口 ${webuiPort} 超时`
}
