/**
 * Pure helpers for NapCat provisioning: loopback port probing, atomic token/config generation,
 * mirror URL resolution, ZIP path/magic validation, PNG IHDR inspection, and QQ path detection.
 * Adapted from `xingzhu/dsh-dafeiyu-home/lib/napcat.mjs` (MIT).
 *
 * @module packages/avenlo/qq/src/napcat-provisioner-helpers.ts
 */

import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import net, { isIP } from 'node:net'
import { basename, dirname, join } from 'node:path'
import { isPrivateOrLoopbackIp } from './media-guard.ts'
import {
  isNapcatDir,
  isStandaloneNodeNapcatDir,
  LAUNCHER_ORDER,
  locateNapcatDir,
  MARKER_FILES,
  napcatMarkers,
  pickLauncher,
  resolveNapcatConfigDir,
} from './napcat-node-layout.ts'
import {
  extractOb11WsFromConfig,
  isRecord,
  isSameOrParentPath,
  sleepAbortable,
  stripOuterQuotes,
} from './qq-shared-utils.ts'
import type { LoggerLike } from './types.ts'

export {
  isNapcatDir,
  isStandaloneNodeNapcatDir,
  LAUNCHER_ORDER,
  locateNapcatDir,
  MARKER_FILES,
  napcatMarkers,
  pickLauncher,
  resolveNapcatConfigDir,
}

/** Default upstream NapCat GitHub repository slug (sole repo whose GitHub Releases API digest is trusted). */
export const NAPCAT_DEFAULT_REPO = 'NapNeko/NapCatQQ' as const
/** Ordered NapCat GitHub release repositories (official upstream first; secondary mirrors require pinned SHA-256). */
export const NAPCAT_RELEASE_REPOS: readonly string[] = [
  'NapNeko/NapCatQQ',
  'XingYunStar/NapCatQQ',
]

/** Check whether `repo` is the primary upstream NapCat repository whose GitHub Releases API digest may be trusted. */
export function isPrimaryNapcatReleaseRepo(repo: string | undefined): boolean {
  return typeof repo === 'string' && repo.trim().toLowerCase() === NAPCAT_DEFAULT_REPO.toLowerCase()
}
/** Official NapCat GitHub Releases latest endpoint. */
export const NAPCAT_RELEASE_API = 'https://api.github.com/repos/NapNeko/NapCatQQ/releases/latest' as const
/** Official NapCat Windows release asset filenames. */
export const NAPCAT_ASSETS = {
  shell: 'NapCat.Shell.zip',
  node: 'NapCat.Shell.Windows.Node.zip',
} as const
/** Default download rotation order: direct GitHub first, third-party mirrors as fallback only. */
export const NAPCAT_MIRROR_DEFAULTS: readonly string[] = [
  '',
  'https://gh-proxy.com/',
  'https://ghproxy.net/',
  'https://gh-proxy.org/',
  'https://hk.gh-proxy.com/',
]
/** Default NapCat WebUI loopback TCP port. */
export const DEFAULT_WEBUI_PORT = 6099
/** Default NapCat OneBot v11 WebSocket loopback TCP port. */
export const DEFAULT_ONEBOT_PORT = 3001
/** Windows registry uninstall keys probed for local QQ NT installation. */
export const QQ_REG_KEYS = [
  'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\QQ',
  'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\QQ',
  'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\QQ',
] as const

/** Structured error raised during NapCat installation or configuration. */
export class NapCatInstallError extends Error {
  /** Machine-readable error code for structured diagnostics and UI mapping. */
  readonly code: string
  /** Pipeline stage identifier where the failure occurred. */
  readonly stage: string
  /** HTTP status code associated with the failure, or 0. */
  readonly httpStatus: number
  /** Source URL involved in the failure, if any. */
  readonly url: string
  /** Target filesystem directory or path involved in the failure. */
  readonly targetDir: string
  /** Optional remediation hint for callers. */
  readonly hint: string
  /** Raw low-level diagnostic detail. */
  readonly detail: string

  constructor(
    message: string,
    info: {
      readonly code?: string | undefined
      readonly stage?: string | undefined
      readonly httpStatus?: number | undefined
      readonly url?: string | undefined
      readonly targetDir?: string | undefined
      readonly hint?: string | undefined
      readonly detail?: string | undefined
      readonly cause?: unknown
    } = {},
  ) {
    super(message, info.cause !== undefined ? { cause: info.cause } : undefined)
    this.name = 'NapCatInstallError'
    this.code = info.code ?? ''
    this.stage = info.stage ?? ''
    this.httpStatus = info.httpStatus ?? 0
    this.url = info.url ?? ''
    this.targetDir = info.targetDir ?? ''
    this.hint = info.hint ?? ''
    this.detail = info.detail ?? ''
  }
}

/** Scrub tokens, secrets, and 32+ hex credentials from NapCat launcher log lines.
 * @param line - Raw log line text.
 * @returns Redacted log line. */
export function scrubSensitiveLine(line: string): string {
  return line
    .replace(/二维码解码URL[:：]\s*\S+/giu, '二维码解码URL: ***')
    .replace(/(token|secret|password|appid|appsecret)\s*[=:]\s*\S+/giu, '$1=***')
    .replace(/\b[0-9a-f]{32,}\b/giu, m => `${m.slice(0, 6)}***`)
}

/** Generate a 32-character cryptographically random lowercase hex token.
 * @returns Random hex token string. */
export function randomToken(): string {
  return randomBytes(16).toString('hex')
}

/** Validate and coerce an integer TCP port in `1..65535`.
 * @param value - Candidate port value.
 * @returns Valid port number or `null`. */
export function asValidPort(value: unknown): number | null {
  const port = Number(value)
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null
}

/** Validate a non-empty token string of at least 8 characters.
 * @param value - Candidate token value.
 * @returns Trimmed token string or `null`. */
export function asValidToken(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length >= 8 ? trimmed : null
}

function asUnknownArray(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? (value as readonly unknown[]) : []
}

/** Apply POSIX file permissions on a best-effort basis without throwing on Windows.
 * @param file - Target file path.
 * @param mode - Numeric POSIX mode (default `0o600`).
 * @returns `true` when `chmodSync` succeeded. */
export function chmodBestEffort(file: string, mode = 0o600): boolean {
  try {
    chmodSync(file, mode)
    return true
  } catch {
    return false
  }
}

/** Read and parse a JSON object file, returning `null` when absent or invalid.
 * @param filePath - Path to the JSON file.
 * @returns Parsed JSON record or `null`. */
export function readJsonSafe(filePath: string): Record<string, unknown> | null {
  try {
    if (!existsSync(filePath)) return null
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'))
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** Atomically write a JSON payload via a sibling temporary file and rename.
 * @param filePath - Destination JSON file path.
 * @param value - Serializable JSON value. */
export function writeJsonAtomic(filePath: string, value: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  try {
    renameSync(tmpPath, filePath)
  } catch {
    writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    try {
      rmSync(tmpPath, { force: true })
    } catch {
      return
    }
  }
}

/** Assert that `target` equals or resides inside `root`, throwing `NapCatInstallError` otherwise.
 * @param root - Enclosing root directory.
 * @param target - Candidate target path.
 * @returns `true` when the containment invariant holds. */
export function assertInside(root: string, target: string): true {
  if (!isSameOrParentPath(root, target)) {
    throw new NapCatInstallError(`目标路径不在托管目录内，拒绝写入：${target}`, { stage: 'prepare', targetDir: target })
  }
  return true
}

/** Escape single quotes for safe interpolation inside PowerShell single-quoted literals.
 * @param text - Raw string to escape.
 * @returns PowerShell single-quote escaped text. */
export function escapePowerShell(text: string): string {
  return text.replace(/'/gu, "''")
}

/** Sanitize a NapCat release version into a safe relative directory name.
 * @param version - Raw release version string.
 * @returns Safe non-dot-prefixed directory name. */
export function safeVersionDirName(version: string): string {
  const clean = version.trim().replace(/[^0-9A-Za-z._-]/gu, '_').slice(0, 64)
  return !clean || clean.startsWith('.') ? `v${clean || 'manual'}` : clean
}

/** Extract a semantic version substring from a NapCat directory name.
 * @param dir - Directory path or name.
 * @returns Extracted version string or empty string. */
export function versionFromDirName(dir: string): string {
  const match = /(\d+\.\d+\.\d+(?:[-.][0-9A-Za-z]+)?)/u.exec(basename(dir))
  return match?.[1] ?? ''
}

function extractExecutablePath(text: string): string {
  const raw = text.trim()
  if (!raw) return ''
  const quoted = /^"([^"]+)"/u.exec(raw)
  if (quoted?.[1]) return quoted[1]
  const exe = /^(.+?\.exe)(?:\s|$)/iu.exec(raw)
  return exe?.[1] ?? raw
}

/** Parse `reg.exe query` output into a key-value map.
 * @param text - Raw `reg.exe query` stdout text.
 * @returns Parsed registry string values by key name. */
export function parseRegValues(text: string): Record<string, string> {
  const values: Record<string, string> = {}
  for (const line of text.split(/\r?\n/u)) {
    const match = /^\s+([A-Za-z0-9_.-]+)\s+REG_(?:SZ|EXPAND_SZ|MULTI_SZ)\s+(.*)$/u.exec(line)
    if (match?.[1] && match[2] !== undefined) values[match[1]] = match[2].trim()
  }
  return values
}

/** Derive `QQ.exe` path from Windows uninstall registry values.
 * @param values - Key-value registry map from `parseRegValues`.
 * @returns Candidate `QQ.exe` path or empty string. */
export function qqExeFromRegistryValues(values: Record<string, string>): string {
  const candidates: string[] = []
  if (values.UninstallString) candidates.push(extractExecutablePath(values.UninstallString))
  if (values.InstallLocation) candidates.push(stripOuterQuotes(values.InstallLocation))
  if (values.DisplayIcon) candidates.push(values.DisplayIcon.replace(/,\d+\s*$/u, '').trim())
  for (const candidate of candidates) {
    const text = stripOuterQuotes(candidate)
    if (!text) continue
    if (/QQ\.exe$/iu.test(text)) return text
    if (/\.exe$/iu.test(text)) return join(dirname(text), 'QQ.exe')
    const name = basename(text)
    if (name && !/\.[A-Za-z0-9]{2,5}$/u.test(name)) return join(text, 'QQ.exe')
  }
  return ''
}

/** Common Windows QQ NT install locations used when registry probing misses.
 * @returns Deduplicated list of candidate `QQ.exe` paths. */
export function commonQQPathsWindows(): string[] {
  const out = ['C:\\Program Files\\Tencent\\QQNT\\QQ.exe', 'C:\\Program Files (x86)\\Tencent\\QQNT\\QQ.exe']
  for (const envName of ['ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA']) {
    const root = process.env[envName]
    if (!root) continue
    out.push(join(root, 'Tencent', 'QQNT', 'QQ.exe'))
    if (envName === 'LOCALAPPDATA') out.push(join(root, 'Programs', 'Tencent', 'QQNT', 'QQ.exe'))
  }
  return [...new Set(out)]
}

/** Parse JSON output of `Get-CimInstance Win32_Process`.
 * @param text - Raw PowerShell JSON stdout.
 * @returns Parsed `{ pid, path }` records, or `null` on invalid JSON. */
export function parseCimProcessJson(text: string): Array<{ readonly pid: number; readonly path: string }> | null {
  const raw = text.trim()
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    const list = Array.isArray(parsed) ? parsed : [parsed]
    const out: Array<{ readonly pid: number; readonly path: string }> = []
    for (const item of list) {
      if (!isRecord(item)) continue
      const pid = Number(item.ProcessId) || 0
      if (pid > 0) out.push({ pid, path: typeof item.ExecutablePath === 'string' ? item.ExecutablePath : '' })
    }
    return out
  } catch {
    return null
  }
}

/** Parse JSON output of `Get-CimInstance Win32_Process` including `CommandLine`.
 * @param text - Raw PowerShell JSON stdout.
 * @returns Parsed process metadata records, or `null` on invalid JSON. */
export function parseCimProcessDetailJson(
  text: string,
): Array<{ readonly pid: number; readonly executablePath: string; readonly commandLine: string }> | null {
  const raw = text.trim()
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    const list = Array.isArray(parsed) ? parsed : [parsed]
    const out: Array<{ readonly pid: number; readonly executablePath: string; readonly commandLine: string }> = []
    for (const item of list) {
      if (!isRecord(item)) continue
      const pid = Number(item.ProcessId) || 0
      if (pid > 0) {
        out.push({
          pid,
          executablePath: typeof item.ExecutablePath === 'string' ? item.ExecutablePath : '',
          commandLine: typeof item.CommandLine === 'string' ? item.CommandLine : '',
        })
      }
    }
    return out
  } catch {
    return null
  }
}

function extractCommandArgv0(commandLine: string): string {
  const raw = commandLine.trim()
  if (!raw) return ''
  const quoted = /^"([^"]+)"/u.exec(raw)
  if (quoted?.[1]) return quoted[1]
  const driveExe = /^([a-z]:[^"\r\n]*?\.exe)(?:\s|$)/iu.exec(raw)
  if (driveExe?.[1]) return driveExe[1]
  const firstTok = /^([^\s"]+)/u.exec(raw)
  return firstTok?.[1] ?? ''
}

function isNapcatOrQqExecutableBasename(rawPath: string): boolean {
  const clean = stripOuterQuotes(rawPath).replace(/\\/gu, '/')
  const base = clean ? (clean.split('/').pop() ?? '').toLowerCase() : ''
  return base === 'qq.exe' || /^napcat(?:[a-z0-9._-]*)?(?:\.exe)?$/iu.test(base)
}

function containsManagedDirReference(text: string, normManagedDir: string): boolean {
  if (!normManagedDir) return false
  const normText = text.replace(/\\/gu, '/').toLowerCase()
  let idx = normText.indexOf(normManagedDir)
  while (idx !== -1) {
    const before = idx > 0 ? normText[idx - 1] : ''
    const after = normText[idx + normManagedDir.length] ?? ''
    const leftOk = idx === 0 || before === ' ' || before === '\t' || before === '"' || before === "'" || before === '='
    const rightOk = after === '' || after === '/' || after === ' ' || after === '\t' || after === '"' || after === "'"
    if (leftOk && rightOk) return true
    idx = normText.indexOf(normManagedDir, idx + 1)
  }
  return false
}

/** Verify that WMI process metadata belongs to QQ.exe, NapCat, or the exact managed NapCat directory.
 * @param meta - Process `executablePath` and `commandLine` strings.
 * @param managedDir - Managed NapCat directory path.
 * @returns `true` only when the executable basename is `qq.exe`/`napcat*` or references `managedDir` on a path boundary. */
export function isNapcatProcessMetadata(
  meta: { readonly executablePath: string; readonly commandLine: string },
  managedDir: string,
): boolean {
  const execRaw = meta.executablePath.trim()
  const cmdRaw = meta.commandLine.trim()
  if (!execRaw && !cmdRaw) return false
  if (execRaw && isNapcatOrQqExecutableBasename(execRaw)) return true
  const normDir = managedDir.trim().replace(/\\/gu, '/').replace(/\/+$/u, '').toLowerCase()
  if (normDir) {
    if (execRaw && containsManagedDirReference(stripOuterQuotes(execRaw), normDir)) return true
    if (cmdRaw && containsManagedDirReference(cmdRaw, normDir)) return true
  }
  if (!execRaw && cmdRaw) {
    const argv0 = extractCommandArgv0(cmdRaw)
    if (argv0 && isNapcatOrQqExecutableBasename(argv0)) return true
  }
  return false
}

/** Check whether a loopback TCP port is currently free to bind.
 * @param port - TCP port to probe.
 * @param host - Bind address (default `127.0.0.1`).
 * @returns `true` when the port can be bound exclusively. */
export function isPortFree(port: number, host = '127.0.0.1'): Promise<boolean> {
  if (asValidPort(port) === null) return Promise.resolve(false)
  return new Promise((resolve) => {
    const server = net.createServer()
    server.unref()
    server.once('error', () => { resolve(false) })
    server.listen({ port, host, exclusive: true }, () => {
      server.close(() => { resolve(true) })
    })
  })
}

/** Find an unused loopback TCP port starting at `startPort` (scanning up to `span` ports).
 * @param startPort - First candidate TCP port.
 * @param options - Optional scan span and bind host.
 * @returns First available TCP port number. */
export async function pickFreePort(
  startPort: number,
  options: { readonly span?: number; readonly host?: string } = {},
): Promise<number> {
  if (asValidPort(startPort) === null) throw new NapCatInstallError(`起始端口不合法：${startPort}`, { stage: 'port' })
  const span = options.span && options.span > 0 ? Math.min(200, Math.trunc(options.span)) : 100
  const host = options.host ?? '127.0.0.1'
  for (let offset = 0; offset < span; offset += 1) {
    const candidate = startPort + offset
    if (candidate > 65535) break
    if (await isPortFree(candidate, host)) return candidate
  }
  throw new NapCatInstallError(`从 ${startPort} 起连续 ${span} 个本机端口均被占用`, { stage: 'port' })
}

/** Probe whether a loopback TCP port is accepting connections.
 * @param port - TCP port to probe.
 * @param options - Optional host and connect timeout.
 * @returns `true` when a TCP connection succeeds. */
export function isPortOpen(port: number, options: { readonly host?: string; readonly timeoutMs?: number } = {}): Promise<boolean> {
  if (asValidPort(port) === null) return Promise.resolve(false)
  const host = options.host ?? '127.0.0.1'
  const timeoutMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : 1000
  return new Promise((resolve) => {
    let settled = false
    const socket = net.connect({ port, host })
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => { finish(true) })
    socket.once('timeout', () => { finish(false) })
    socket.once('error', () => { finish(false) })
  })
}

/** Wait until a loopback port stops listening after stopping a spawned process.
 * @param port - TCP port to watch.
 * @param timeoutMs - Maximum wait duration in milliseconds.
 * @returns `true` when the port closed before timeout. */
export async function waitPortClosed(port: number, timeoutMs = 10_000): Promise<boolean> {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (!(await isPortOpen(port, { timeoutMs: 400 }))) return true
    await sleepAbortable(300, { onAbort: 'resolve' })
  }
  return false
}

/** Result returned by `ensureNapcatTokens`. */
export interface EnsuredNapcatTokens {
  readonly dir: string
  readonly configDir: string
  readonly webui: { readonly host: '127.0.0.1'; readonly port: number; readonly token: string; readonly file: string }
  readonly onebot: { readonly host: '127.0.0.1'; readonly port: number; readonly token: string; readonly file: string }
  readonly created: { readonly webui: boolean; readonly onebot: boolean }
}

/**
 * Idempotently ensure `webui.json` and `onebot11.json` exist inside NapCat's active config directory
 * (`napcat/config` for standalone Node installs, `config` for classic Shell installs), strictly
 * enforcing `127.0.0.1` binding, `array` message format, self-message reporting, and 32-hex tokens.
 * @param dir - NapCat installation directory.
 * @param options - Optional port ranges and force-regeneration flag.
 * @returns Resolved WebUI and OneBot loopback endpoint credentials.
 */
export async function ensureNapcatTokens(
  dir: string,
  options: {
    readonly webuiPortStart?: number | undefined
    readonly onebotPortStart?: number | undefined
    readonly force?: boolean | undefined
  } = {},
): Promise<EnsuredNapcatTokens> {
  const base = dir.trim()
  if (!base) throw new NapCatInstallError('ensureNapcatTokens 需要 NapCat 安装目录', { stage: 'config' })
  const configDir = resolveNapcatConfigDir(base)
  mkdirSync(configDir, { recursive: true })

  const webuiFile = join(configDir, 'webui.json')
  const existingWebui = readJsonSafe(webuiFile) ?? {}
  let webuiPort = !options.force ? (asValidPort(existingWebui.port) ?? 0) : 0
  let webuiToken = !options.force ? (asValidToken(existingWebui.token) ?? '') : ''
  const createdWebui = !webuiPort || !webuiToken || options.force === true
  if (!webuiPort) webuiPort = await pickFreePort(options.webuiPortStart ?? DEFAULT_WEBUI_PORT)
  if (!webuiToken) webuiToken = randomToken()
  const webuiConfig = {
    ...existingWebui,
    host: '127.0.0.1',
    port: webuiPort,
    token: webuiToken,
    loginRate: typeof existingWebui.loginRate === 'number' && existingWebui.loginRate > 0 ? existingWebui.loginRate : 3,
  }
  if (JSON.stringify(readJsonSafe(webuiFile)) !== JSON.stringify(webuiConfig)) {
    writeJsonAtomic(webuiFile, webuiConfig)
    chmodBestEffort(webuiFile, 0o600)
  }

  const onebotFile = join(configDir, 'onebot11.json')
  const existingOnebot = readJsonSafe(onebotFile) ?? {}
  const existingNet = isRecord(existingOnebot.network) ? existingOnebot.network : {}
  const existingServers = asUnknownArray(existingNet.websocketServers)
  const firstServer = isRecord(existingServers[0]) ? existingServers[0] : {}
  let onebotPort = !options.force ? (asValidPort(firstServer.port) ?? 0) : 0
  let onebotToken = !options.force ? (asValidToken(firstServer.token) ?? '') : ''
  const createdOnebot = !onebotPort || !onebotToken || options.force === true || existingServers.length === 0
  if (!onebotPort) onebotPort = await pickFreePort(options.onebotPortStart ?? DEFAULT_ONEBOT_PORT)
  if (!onebotToken) onebotToken = randomToken()
  const wsServer = {
    ...firstServer,
    name: typeof firstServer.name === 'string' && firstServer.name ? firstServer.name : 'avenlo-qq',
    enable: true,
    host: '127.0.0.1',
    port: onebotPort,
    messagePostFormat: 'array',
    reportSelfMessage: true,
    token: onebotToken,
    enableForcePushEvent: true,
    debug: false,
    heartInterval: 30_000,
  }
  const onebotConfig = {
    ...existingOnebot,
    network: {
      httpServers: asUnknownArray(existingNet.httpServers),
      httpClients: asUnknownArray(existingNet.httpClients),
      websocketServers: [wsServer, ...existingServers.slice(1)],
      websocketClients: asUnknownArray(existingNet.websocketClients),
    },
    musicSignUrl: typeof existingOnebot.musicSignUrl === 'string' ? existingOnebot.musicSignUrl : '',
    enableLocalFile2Url: existingOnebot.enableLocalFile2Url === true,
    parseMultMsg: existingOnebot.parseMultMsg === true,
  }
  if (JSON.stringify(readJsonSafe(onebotFile)) !== JSON.stringify(onebotConfig)) {
    writeJsonAtomic(onebotFile, onebotConfig)
    chmodBestEffort(onebotFile, 0o600)
  }
  return {
    dir: base,
    configDir,
    webui: { host: '127.0.0.1', port: webuiPort, token: webuiToken, file: webuiFile },
    onebot: { host: '127.0.0.1', port: onebotPort, token: onebotToken, file: onebotFile },
    created: { webui: createdWebui, onebot: createdOnebot },
  }
}

function listSortedDirNames(dir: string): string[] {
  try {
    return readdirSync(dir).sort()
  } catch {
    return []
  }
}

/** Atomically update the managed `webui.json` port when NapCat binds a different live `observedPort`. */
export function syncManagedWebuiPort(
  dir: string,
  port: number,
  token: string,
  log?: LoggerLike,
): boolean {
  if (!dir.trim() || asValidPort(port) === null) return false
  const primaryConfigDir = resolveNapcatConfigDir(dir)
  const fallbackConfigDir = join(dir, 'config')
  const primaryFile = join(primaryConfigDir, 'webui.json')
  const fallbackFile = join(fallbackConfigDir, 'webui.json')
  const primaryExisting = readJsonSafe(primaryFile)
  const fallbackExisting = primaryConfigDir !== fallbackConfigDir ? readJsonSafe(fallbackFile) : null
  const targetFile = primaryExisting !== null
    ? primaryFile
    : (fallbackExisting !== null ? fallbackFile : primaryFile)
  const existing = primaryExisting ?? fallbackExisting ?? {}
  const nextToken = asValidToken(existing.token) ?? token
  const nextConfig = {
    ...existing,
    host: '127.0.0.1',
    port,
    ...(nextToken ? { token: nextToken } : {}),
  }
  try {
    writeJsonAtomic(targetFile, nextConfig)
    chmodBestEffort(targetFile, 0o600)
    return true
  } catch (err) {
    log?.warn?.(
      `[avenlo-qq/napcat] failed to sync observed WebUI port ${port} to webui.json: ${err instanceof Error ? err.message : String(err)}`,
    )
    return false
  }
}

/**
 * Read NapCat WebUI and OneBot config files, prioritizing `onebot11_<uin>.json` when `preferredUin` is known.
 * @param dir - NapCat installation directory.
 * @param manifest - Optional managed manifest fallback object.
 * @param preferredUin - Optional QQ UIN used to prioritize UIN-specific OneBot config.
 * @param options - Optional overrides (e.g., preferring live `manifest.webui.port` for a verified running process).
 * @returns Resolved WebUI and OneBot host, port, and token fields.
 */
export function readNapcatConfigFiles(
  dir: string,
  manifest: Record<string, unknown> | null,
  preferredUin?: string,
  options?: { readonly preferManifestWebuiPort?: boolean | undefined },
): {
  readonly webuiPort: number
  readonly webuiToken: string
  readonly webuiHost: string
  readonly onebotPort: number
  readonly onebotToken: string
  readonly onebotHost: string
} {
  const primaryConfigDir = resolveNapcatConfigDir(dir)
  const fallbackConfigDir = join(dir, 'config')
  const configDirs = primaryConfigDir === fallbackConfigDir
    ? [primaryConfigDir]
    : [primaryConfigDir, fallbackConfigDir]
  const webuiPrimary = readJsonSafe(join(primaryConfigDir, 'webui.json'))
  const webuiFallback = configDirs.length > 1 ? readJsonSafe(join(fallbackConfigDir, 'webui.json')) : null
  const uinDigits = (preferredUin ?? '').replace(/\D/gu, '')
  const candidateFiles: string[] = []
  for (const cfgDir of configDirs) {
    if (uinDigits) candidateFiles.push(join(cfgDir, `onebot11_${uinDigits}.json`))
    candidateFiles.push(join(cfgDir, 'onebot11.json'))
    for (const name of listSortedDirNames(cfgDir)) {
      if (/^onebot11_\d+\.json$/u.test(name)) {
        const full = join(cfgDir, name)
        if (!candidateFiles.includes(full)) candidateFiles.push(full)
      }
    }
  }
  let wsCfg: ReturnType<typeof extractOb11WsFromConfig> | null = null
  for (const file of candidateFiles) {
    const parsed = extractOb11WsFromConfig(readJsonSafe(file))
    if (parsed.found) {
      wsCfg = parsed
      break
    }
  }
  const mWebui = manifest && isRecord(manifest.webui) ? manifest.webui : {}
  const mOnebot = manifest && isRecord(manifest.onebot) ? manifest.onebot : {}
  const fileWebuiPort = asValidPort(webuiPrimary?.port) ?? asValidPort(webuiFallback?.port)
  const manifestWebuiPort = asValidPort(mWebui.port)
  const webuiPort = options?.preferManifestWebuiPort
    ? (manifestWebuiPort ?? fileWebuiPort ?? 0)
    : (fileWebuiPort ?? manifestWebuiPort ?? 0)
  const webuiToken = asValidToken(webuiPrimary?.token) ?? asValidToken(webuiFallback?.token) ?? asValidToken(mWebui.token) ?? ''
  const onebotPort = asValidPort(wsCfg?.port) ?? asValidPort(mOnebot.port) ?? 0
  const onebotToken = asValidToken(wsCfg?.token) ?? asValidToken(mOnebot.token) ?? ''
  const webuiHost = (typeof webuiPrimary?.host === 'string' && webuiPrimary.host)
    ? webuiPrimary.host
    : ((typeof webuiFallback?.host === 'string' && webuiFallback.host)
      ? webuiFallback.host
      : (typeof mWebui.host === 'string' ? mWebui.host : '127.0.0.1'))
  return {
    webuiPort,
    webuiToken,
    webuiHost,
    onebotPort,
    onebotToken,
    onebotHost: wsCfg?.host ? wsCfg.host : (typeof mOnebot.host === 'string' ? mOnebot.host : '127.0.0.1'),
  }
}

const FORBIDDEN_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa', '.lan', '.localdomain'] as const
const SAFE_RELEASE_SEGMENT_RE = /^[A-Za-z0-9._+-]{1,128}$/u

function mirrorErr(code: string, detail: string, cause?: unknown): NapCatInstallError {
  return new NapCatInstallError(`${code}: ${detail}`, { stage: 'resolve', code, cause })
}

/** Verify a single GitHub release path segment (tag, owner, repo, or asset) is free of traversal or percent escapes.
 * @param value - Candidate segment string.
 * @returns `true` when safe for URL path interpolation. */
export function isSafeReleaseSegment(value: string): boolean {
  const s = value.trim()
  if (!s || s === '.' || s === '..' || s.startsWith('.') || s.includes('..') || s.includes('%')) return false
  return SAFE_RELEASE_SEGMENT_RE.test(s)
}

/** Check whether a parsed URL hostname is a permitted public host (non-loopback, non-private, non-local).
 * @param rawHostname - Parsed URL hostname.
 * @returns `true` when structurally safe for public outbound HTTPS. */
export function isSafePublicHostname(rawHostname: string): boolean {
  const unbracketed = rawHostname.toLowerCase().replace(/^\[|\]$/gu, '')
  const host = unbracketed.replace(/\.$/u, '')
  if (!host || host === 'localhost' || FORBIDDEN_HOST_SUFFIXES.some(sfx => host.endsWith(sfx))) return false
  if (isIP(unbracketed) !== 0) return !isPrivateOrLoopbackIp(unbracketed) && !/^::ffff:/iu.test(unbracketed)
  return host.includes('.')
}

function decodePathStrict(pathname: string): string | null {
  try { return decodeURIComponent(pathname) } catch { return null }
}

/** Validate and normalize an HTTPS download mirror base URL, blocking SSRF, credentials, and scheme bypasses.
 * @param rawBase - Candidate mirror base URL string.
 * @returns Normalized HTTPS mirror base URL without trailing slashes. */
export function validateMirrorBaseUrl(rawBase: string): string {
  const trimmed = rawBase.trim()
  if (!trimmed) throw mirrorErr('INVALID_MIRROR_URL', 'download mirror URL is empty')
  let parsed: URL
  try { parsed = new URL(trimmed) } catch (err) { throw mirrorErr('INVALID_MIRROR_URL', 'download mirror URL is malformed', err) }
  if (parsed.protocol !== 'https:') throw mirrorErr('MIRROR_HTTPS_REQUIRED', 'download mirror URL must use https://')
  if (parsed.username || parsed.password) throw mirrorErr('MIRROR_CREDENTIALS_FORBIDDEN', 'download mirror URL must not contain credentials')
  if (parsed.search || parsed.hash) throw mirrorErr('MIRROR_QUERY_FORBIDDEN', 'download mirror URL must not contain query or fragment')
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, '').replace(/\.$/u, '')
  if (!isSafePublicHostname(parsed.hostname)) throw mirrorErr('MIRROR_HOST_FORBIDDEN', 'download mirror host is not a public endpoint')
  if (host !== 'github.com' && host.includes('github.com')) throw mirrorErr('MIRROR_HOST_FORBIDDEN', 'lookalike github.com host rejected')
  const slashIdx = trimmed.indexOf('/', 8)
  const rawPath = (slashIdx >= 0 ? trimmed.slice(slashIdx) : '').replace(/\/+$/u, '')
  const cleanPath = parsed.pathname.replace(/\/+$/u, '')
  const decodedPath = decodePathStrict(cleanPath)
  const badChars = /[\\@\x00-\x1f\x7f]/u
  if (decodedPath === null || badChars.test(rawPath) || badChars.test(cleanPath) || badChars.test(decodedPath)) {
    throw mirrorErr('MIRROR_PATH_FORBIDDEN', 'download mirror path contains forbidden characters')
  }
  if (host === 'github.com' && (cleanPath !== '' || rawPath !== '')) {
    throw mirrorErr('MIRROR_PATH_FORBIDDEN', 'github.com mirror must not include path suffix')
  }
  const exactEmbeddedGithub = rawPath.toLowerCase() === '/https://github.com' && cleanPath.toLowerCase() === '/https://github.com'
  const unsafePath = rawPath.includes('%') || rawPath.includes('..') || rawPath.includes('//') || /https?:/iu.test(rawPath)
    || cleanPath.includes('%') || /https?:/iu.test(cleanPath) || /https?:/iu.test(decodedPath)
    || cleanPath.includes('//') || decodedPath.includes('//')
    || decodedPath.split('/').some(seg => seg === '.' || seg === '..') || cleanPath.includes('..')
  if (!exactEmbeddedGithub && unsafePath) throw mirrorErr('MIRROR_PATH_FORBIDDEN', 'download mirror path is not permitted')
  return `${parsed.origin}${cleanPath}`
}

/** Compose a NapCat release download URL from a validated HTTPS mirror prefix, tag, asset filename, and optional repo.
 * @param input - Mirror base URL, release tag, asset filename, and optional repository slug.
 * @returns Full HTTPS download URL. */
export function resolveDownloadUrl(input: {
  readonly mirrorBase: string
  readonly tag: string
  readonly assetName: string
  readonly repo?: string | undefined
}): string {
  const base = validateMirrorBaseUrl(input.mirrorBase)
  const parsed = new URL(base)
  const version = input.tag.trim()
  const asset = input.assetName.trim()
  const repoParts = (input.repo ?? NAPCAT_DEFAULT_REPO).trim().split('/')
  const [owner = '', repoName = ''] = repoParts
  if (
    repoParts.length !== 2 || !isSafeReleaseSegment(owner) || !isSafeReleaseSegment(repoName)
    || !isSafeReleaseSegment(version) || !isSafeReleaseSegment(asset)
  ) {
    throw mirrorErr('INVALID_DOWNLOAD_TARGET', 'invalid release tag, repository, or asset name')
  }
  const tail = `${owner}/${repoName}/releases/download/${version}/${asset}`
  const isDirectGithub = parsed.hostname.toLowerCase() === 'github.com'
    || parsed.pathname.toLowerCase() === '/https://github.com'
  return isDirectGithub ? `${base}/${tail}` : `${base}/https://github.com/${tail}`
}

/** Validate archive entry paths, rejecting absolute paths, Windows drives, NT device prefixes, and `..` traversal.
 * @param names - Archive entry path list.
 * @returns `true` when all entries are safe relative paths. */
export function validateZipEntryNames(names: readonly string[]): true {
  for (const raw of names) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    if (/^(?:\\\\[?.]\\|\\[?]{2}\\)/u.test(trimmed)) {
      throw new NapCatInstallError(`压缩包包含 Windows 设备路径，拒绝解压：${trimmed}`, { stage: 'extract' })
    }
    const normalized = trimmed.replace(/\\/gu, '/')
    if (normalized.startsWith('/') || normalized.startsWith('/??/')) {
      throw new NapCatInstallError(`压缩包里有绝对路径条目，拒绝解压：${normalized}`, { stage: 'extract' })
    }
    if (/^[A-Za-z]:/u.test(normalized)) {
      throw new NapCatInstallError(`压缩包里有盘符路径条目，拒绝解压：${normalized}`, { stage: 'extract' })
    }
    const segments = normalized.split('/').filter(Boolean)
    if (segments.includes('..')) {
      throw new NapCatInstallError(`压缩包里有 .. 路径穿越条目，拒绝解压：${normalized}`, { stage: 'extract' })
    }
    if (segments.some(seg => seg.includes(':') || /[. ]$/u.test(seg))) {
      throw new NapCatInstallError(`压缩包里有非法数据流或结尾点号/空格条目，拒绝解压：${normalized}`, { stage: 'extract' })
    }
  }
  return true
}

/** Verify ZIP file header magic (`PK\x03\x04` or empty archive `PK\x05\x06`).
 * @param filePath - Downloaded archive file path.
 * @returns `true` when ZIP magic bytes match. */
export function validateZipMagic(filePath: string): true {
  let fd = 0
  try {
    fd = openSync(filePath, 'r')
    const head = Buffer.alloc(4)
    readSync(fd, head, 0, 4, 0)
    const ok = head[0] === 0x50 && head[1] === 0x4b
      && ((head[2] === 0x03 && head[3] === 0x04) || (head[2] === 0x05 && head[3] === 0x06))
    if (!ok) {
      throw new NapCatInstallError('下载到的文件不是有效 ZIP（可能被代理/登录页拦截），拒绝解压', {
        stage: 'download',
        targetDir: filePath,
      })
    }
    return true
  } finally {
    if (fd) closeSync(fd)
  }
}

/** Release asset descriptor from GitHub Releases API or pinned fallback redirect. */
export interface NapCatReleaseAsset {
  readonly name: string
  readonly size?: number | undefined
  readonly browser_download_url?: string | undefined
  readonly url?: string | undefined
  readonly digest?: string | undefined
}

/** Find a matching NapCat Windows release asset (`'shell'`/`'node'` or filename), falling back to the alternate package.
 * @param assets - Candidate release assets.
 * @param wanted - Asset kind (`'shell'` | `'node'`) or exact filename.
 * @returns Matched release asset descriptor or `null`. */
export function findReleaseAsset(assets: readonly NapCatReleaseAsset[], wanted: string): NapCatReleaseAsset | null {
  const mapped = wanted === 'shell' ? NAPCAT_ASSETS.shell : (wanted === 'node' ? NAPCAT_ASSETS.node : wanted)
  const exact = assets.find(a => a.name.toLowerCase() === mapped.toLowerCase())
  if (exact) return exact
  const fallbackName = /windows\.node/iu.test(mapped) ? NAPCAT_ASSETS.shell : NAPCAT_ASSETS.node
  return assets.find(a => a.name.toLowerCase() === fallbackName.toLowerCase()) ?? null
}

/** Pick the requested NapCat asset (`'shell'`/`'node'` or filename), falling back to the alternate official package.
 * @param assets - Candidate release assets.
 * @param wanted - Asset kind (`'shell'` | `'node'`) or exact filename.
 * @returns Matched release asset descriptor. */
export function pickReleaseAsset(assets: readonly NapCatReleaseAsset[], wanted: string): NapCatReleaseAsset {
  const found = findReleaseAsset(assets, wanted)
  if (found) return found
  throw new NapCatInstallError('RELEASE_ASSET_MISSING: release contains no matching Windows NapCat asset', {
    stage: 'resolve',
    code: 'RELEASE_ASSET_MISSING',
  })
}

/** Check standard 8-byte PNG signature.
 * @param buffer - Raw image bytes.
 * @returns `true` when PNG magic header matches. */
export function isPngBuffer(buffer: Buffer): boolean {
  return buffer.length >= 8
    && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
    && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
}

/** Validate PNG IHDR dimensions (`64..2048` px) and minimum 100-byte length (supports ~600B 147×147 NapCat PNGs).
 * @param buffer - Raw PNG file bytes.
 * @param minBytes - Minimum accepted byte length (default `100`).
 * @returns `true` when the buffer looks like a valid QR PNG. */
export function looksLikeQrPng(buffer: Buffer, minBytes = 100): boolean {
  if (buffer.length < Math.max(26, minBytes) || !isPngBuffer(buffer)) return false
  const width = buffer.readUInt32BE(16)
  const height = buffer.readUInt32BE(20)
  return width >= 64 && height >= 64 && width <= 2048 && height <= 2048
}
