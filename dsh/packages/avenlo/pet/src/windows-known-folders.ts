/**
 * Instance-scoped Windows KnownFolder (`Desktop`, `MyDocuments` / `Personal`) UTF-8 & UTF-16LE
 * resolution with OneDrive redirection support and composed cloud-placeholder attribute probing
 * (zero module-level mutable singletons).
 */
import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, normalize, parse, win32 } from 'node:path'
import { promisify } from 'node:util'
import { reportPetUnexpectedFallback } from './ephemeral-chat.ts'
import { isUncOrDevicePath } from './file-organizer-security.ts'
import { hasAsciiControl } from './shared.ts'
import {
  CHILD_KILL_CODES,
  WindowsCloudAttributeProber,
  defaultDiskPathExists,
  type CloudPlaceholderStatHint,
  type WindowsAttrProbeProcess,
  type WindowsCloudPlaceholderStatus,
} from './windows-cloud-placeholder.ts'

export {
  WIN32_CLOUD_PLACEHOLDER_MASK,
  WIN32_FILE_ATTRIBUTE_OFFLINE,
  WIN32_FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS,
  WIN32_FILE_ATTRIBUTE_RECALL_ON_OPEN,
  WindowsCloudAttributeProber,
  hasWindowsCloudPlaceholderAttributes,
  queryWindowsFileAttributesBatch,
  type CloudPlaceholderDetector,
  type CloudPlaceholderStatHint,
  type WindowsAttrProbeProcess,
  type WindowsCloudAttributeProberOptions,
  type WindowsCloudPlaceholderStatus,
} from './windows-cloud-placeholder.ts'

const execFileAsync = promisify(execFile)

/** Default pet warehouse folder name created inside the owner's `MyDocuments` folder. */
export const DEFAULT_PET_WAREHOUSE_FOLDER_NAME = 'Avenlo大肥鱼仓库'

const KNOWN_FOLDER_QUERY_TIMEOUT_MS = 4_000

const USER_SHELL_FOLDERS_REG_KEY =
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders'

/** Supported Windows KnownFolders resolved for desktop discovery and warehouse archiving. */
export type WindowsKnownFolder = 'Desktop' | 'MyDocuments'

/** Registry value names under `User Shell Folders` corresponding to {@link WindowsKnownFolder}. */
export type RegistryShellValueName = 'Desktop' | 'Personal'

const REGISTRY_VALUE_BY_FOLDER: Readonly<Record<WindowsKnownFolder, RegistryShellValueName>> = {
  Desktop: 'Desktop',
  MyDocuments: 'Personal',
}

const FALLBACK_SUBDIR_BY_FOLDER: Readonly<Record<WindowsKnownFolder, string>> = {
  Desktop: 'Desktop',
  MyDocuments: 'Documents',
}

/** Shared injectable OS/filesystem hooks for Windows KnownFolder resolution. */
export interface WindowsKnownFolderRunnerHooks {
  readonly platform?: NodeJS.Platform | undefined
  readonly homeDir?: string | undefined
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  readonly pathExists?: ((targetPath: string) => boolean | Promise<boolean>) | undefined
  readonly runPowerShell?: ((folder: WindowsKnownFolder, signal?: AbortSignal) => Promise<string>) | undefined
  readonly runRegQuery?: (
    (valueName: RegistryShellValueName, signal?: AbortSignal) => Promise<string | Buffer>
  ) | undefined
}

/** Injectable options for deterministic cross-platform testing of Windows KnownFolder resolution. */
export interface WindowsKnownFolderResolverOptions extends WindowsKnownFolderRunnerHooks {
  readonly signal?: AbortSignal | undefined
  readonly timeoutMs?: number | undefined
  readonly useCache?: boolean | undefined
}

/** Construction options for an isolated {@link WindowsDesktopEnvironment} instance. */
export interface WindowsDesktopEnvironmentOptions extends WindowsKnownFolderRunnerHooks {
  readonly knownFolderTimeoutMs?: number | undefined
  readonly cloudAttrTimeoutMs?: number | undefined
  readonly cloudAttrCacheTtlMs?: number | undefined
  readonly spawnAttrPowerShell?: (() => WindowsAttrProbeProcess) | undefined
}

function isValidResolvedWindowsFolderPath(candidate: string): boolean {
  if (!candidate || candidate.includes('\uFFFD') || hasAsciiControl(candidate)) {
    return false
  }
  return /^[a-zA-Z]:[\\/]/u.test(candidate) || candidate.startsWith('\\\\') || isAbsolute(candidate)
}

function parentAndRootOf(candidate: string): { readonly parent: string; readonly root: string } {
  if (/^[a-zA-Z]:[\\/]/u.test(candidate) || candidate.startsWith('\\\\')) {
    return { parent: win32.dirname(candidate), root: win32.parse(candidate).root }
  }
  return { parent: dirname(candidate), root: parse(candidate).root }
}

async function verifyFolderOrParentExists(
  candidate: string,
  checkExists: (targetPath: string) => boolean | Promise<boolean>,
): Promise<boolean> {
  if (await checkExists(candidate)) return true
  const { parent, root } = parentAndRootOf(candidate)
  if (!parent || parent === candidate || parent.toLowerCase() === root.toLowerCase()) {
    return false
  }
  return await checkExists(parent)
}

/**
 * Build `cmd.exe` `/d /u /c` arguments that re-emit `reg.exe query` lines through `cmd.exe`'s
 * internal Unicode `echo` in UTF-16LE without GBK/ANSI codepage loss or `&` shell expansion.
 */
export function buildRegQueryUtf16CmdArgs(valueName: RegistryShellValueName): readonly string[] {
  const loop = [
    `for /f "delims=" %i in ('reg.exe query "${USER_SHELL_FOLDERS_REG_KEY}" /v ${valueName}')`,
    'do @(set "_dsh_reg=%i" & cmd /d /u /v:on /c "echo(!_dsh_reg!")',
  ].join(' ')
  return ['/d', '/u', '/c', loop]
}

/**
 * Decode UTF-16LE `Buffer` (or string) stdout from `cmd.exe /d /u /c` registry queries,
 * stripping any optional leading `\uFEFF` BOM.
 */
export function decodeWindowsRegQueryStdout(stdout: Buffer | string): string {
  const decoded = typeof stdout === 'string' ? stdout : stdout.toString('utf16le')
  return decoded.replace(/^\uFEFF/u, '')
}

function expandWindowsRegExpandSz(
  raw: string,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const envLookup = new Map<string, string>()
  for (const [key, val] of Object.entries(env)) {
    if (typeof val === 'string' && val.length > 0) envLookup.set(key.toLowerCase(), val)
  }
  const tokenPattern = /%([^%\\/]+)%/gu
  let cursor = 0
  let out = ''
  for (let match = tokenPattern.exec(raw); match !== null; match = tokenPattern.exec(raw)) {
    out += raw.slice(cursor, match.index)
    cursor = match.index + match[0].length
    const name = match[1] ?? ''
    const resolved = envLookup.get(name.toLowerCase())
    if (resolved !== undefined) {
      out += resolved
    } else if (!/\s/u.test(name)) {
      return undefined
    } else {
      out += match[0]
    }
  }
  out += raw.slice(cursor)
  return out.trim()
}

/**
 * Parse `reg.exe query` output for a `User Shell Folders` entry (`Desktop` or `Personal`),
 * preserving literal `%` in `REG_SZ` values and performing single-pass `%VAR%` expansion
 * on `REG_EXPAND_SZ` values (rejecting unexpanded `%VAR%` placeholders or `\uFFFD` mojibake).
 */
export function parseWindowsUserShellFolderOutput(
  stdout: string | Buffer,
  valueName: RegistryShellValueName,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const text = decodeWindowsRegQueryStdout(stdout)
  const pattern = valueName === 'Desktop'
    ? /^\s*Desktop\s+(REG_(?:EXPAND_)?SZ)\s+(.+?)\s*$/imu
    : /^\s*Personal\s+(REG_(?:EXPAND_)?SZ)\s+(.+?)\s*$/imu
  const match = pattern.exec(text)
  const regType = match?.[1]?.toUpperCase()
  const raw = match?.[2]?.trim()
  if (!regType || !raw || raw.includes('\uFFFD')) return undefined
  const candidate = regType === 'REG_EXPAND_SZ' ? expandWindowsRegExpandSz(raw, env) : raw
  if (candidate === undefined || !isValidResolvedWindowsFolderPath(candidate)) return undefined
  return normalize(candidate)
}

/** Parse `reg.exe query` output for Windows `User Shell Folders\Desktop` and expand `REG_EXPAND_SZ` placeholders. */
export function parseWindowsUserShellDesktopOutput(
  stdout: string | Buffer,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  return parseWindowsUserShellFolderOutput(stdout, 'Desktop', env)
}

/** Parse `reg.exe query` output for Windows `User Shell Folders\Personal` (`MyDocuments`) and expand `REG_EXPAND_SZ`. */
export function parseWindowsUserShellDocumentsOutput(
  stdout: string | Buffer,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  return parseWindowsUserShellFolderOutput(stdout, 'Personal', env)
}

/** Parse UTF-8 stdout emitted by `[Environment]::GetFolderPath(...)` into a normalized path (allowing literal `%`). */
export function parseWindowsKnownFolderPathOutput(stdout: string): string | undefined {
  const stripped = stdout.replace(/^\uFEFF/u, '').trim()
  if (!stripped || stripped.includes('\uFFFD')) return undefined
  const lines = stripped.split(/\r?\n/u).map(line => line.trim()).filter(line => line.length > 0)
  const lastLine = lines.at(-1)
  if (lastLine === undefined || !isValidResolvedWindowsFolderPath(lastLine)) return undefined
  return normalize(lastLine)
}

/** Build the UTF-8 safe PowerShell one-liner querying `[Environment]::GetFolderPath(folder)`. */
export function buildKnownFolderPowerShellScript(folder: WindowsKnownFolder): string {
  return `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; [Console]::Out.Write([Environment]::GetFolderPath('${folder}'))`
}

function normalizeResolverOptions(
  signalOrOptions?: AbortSignal | WindowsKnownFolderResolverOptions,
): WindowsKnownFolderResolverOptions {
  if (signalOrOptions === undefined) return {}
  if (signalOrOptions instanceof AbortSignal) return { signal: signalOrOptions }
  return signalOrOptions
}

function isSafeWarehouseCandidate(
  candidate: string,
  isRestricted?: (candidatePath: string) => boolean,
): boolean {
  if (
    !candidate
    || candidate.includes('\uFFFD')
    || hasAsciiControl(candidate)
    || isUncOrDevicePath(candidate)
    || !isAbsolute(candidate)
  ) {
    return false
  }
  return isRestricted === undefined || !isRestricted(candidate)
}

function isSignalAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true
}

/**
 * Cohesive instance-owned Windows desktop environment encapsulating KnownFolder caches
 * and a composed {@link WindowsCloudAttributeProber} for non-hydrating cloud-placeholder detection.
 */
export class WindowsDesktopEnvironment {
  private readonly options: WindowsDesktopEnvironmentOptions
  private readonly knownFolderCache = new Map<WindowsKnownFolder, string>()
  private readonly cloudProber: WindowsCloudAttributeProber

  constructor(options: WindowsDesktopEnvironmentOptions = {}) {
    this.options = options
    this.cloudProber = new WindowsCloudAttributeProber({
      platform: options.platform,
      pathExists: options.pathExists,
      cloudAttrTimeoutMs: options.cloudAttrTimeoutMs,
      cloudAttrCacheTtlMs: options.cloudAttrCacheTtlMs,
      spawnAttrPowerShell: options.spawnAttrPowerShell,
    })
  }

  /** Effective target platform configured on this environment instance. */
  get platform(): NodeJS.Platform {
    return this.options.platform ?? process.platform
  }

  /** Read a previously cached KnownFolder path from this instance, if available. */
  getCachedKnownFolder(folder: WindowsKnownFolder): string | undefined {
    return this.knownFolderCache.get(folder)
  }

  /** Clear instance-local KnownFolder and cloud-attribute caches. */
  clearCaches(): void {
    this.knownFolderCache.clear()
    this.cloudProber.clearCache()
  }

  private canCacheKnownFolder(callOptions: WindowsKnownFolderResolverOptions): boolean {
    if (callOptions.useCache === false) return false
    if (callOptions.useCache === true) return true
    return callOptions.platform === undefined
      && callOptions.homeDir === undefined
      && callOptions.env === undefined
      && callOptions.runPowerShell === undefined
      && callOptions.runRegQuery === undefined
  }

  private async verifyCandidatePath(
    candidate: string,
    usingRealOsRunner: boolean,
    callPathExists?: (targetPath: string) => boolean | Promise<boolean>,
  ): Promise<boolean> {
    const checkExists = callPathExists ?? this.options.pathExists ?? (usingRealOsRunner ? defaultDiskPathExists : undefined)
    if (checkExists === undefined) return true
    return verifyFolderOrParentExists(candidate, checkExists)
  }

  /**
   * Resolve a Windows KnownFolder (`Desktop` or `MyDocuments`) using UTF-8 PowerShell
   * `[Environment]::GetFolderPath`, falling back to UTF-16LE `cmd.exe /d /u /c` `User Shell Folders`
   * registry expansion and finally `join(homedir(), fallbackSubdir)`.
   */
  async resolveKnownFolder(
    folder: WindowsKnownFolder,
    signalOrOptions?: AbortSignal | WindowsKnownFolderResolverOptions,
  ): Promise<string> {
    const callOpts = normalizeResolverOptions(signalOrOptions)
    const platform = callOpts.platform ?? this.options.platform ?? process.platform
    const baseHome = callOpts.homeDir ?? this.options.homeDir ?? homedir()
    const fallback = normalize(join(baseHome, FALLBACK_SUBDIR_BY_FOLDER[folder]))
    if (platform !== 'win32') return fallback

    const useCache = this.canCacheKnownFolder(callOpts)
    if (useCache) {
      const cached = this.knownFolderCache.get(folder)
      if (cached !== undefined) return cached
    }
    if (isSignalAborted(callOpts.signal)) return fallback

    const timeout = callOpts.timeoutMs ?? this.options.knownFolderTimeoutMs ?? KNOWN_FOLDER_QUERY_TIMEOUT_MS
    const customPs = callOpts.runPowerShell ?? this.options.runPowerShell
    const runPs = customPs ?? (async (targetFolder: WindowsKnownFolder, sig?: AbortSignal) => {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', buildKnownFolderPowerShellScript(targetFolder)],
        { timeout, signal: sig, windowsHide: true, encoding: 'utf8' },
      )
      return stdout
    })

    try {
      const psOut = await runPs(folder, callOpts.signal)
      const parsedPs = parseWindowsKnownFolderPathOutput(psOut)
      if (
        parsedPs !== undefined
        && await this.verifyCandidatePath(parsedPs, customPs === undefined, callOpts.pathExists)
      ) {
        if (useCache && !isSignalAborted(callOpts.signal)) this.knownFolderCache.set(folder, parsedPs)
        return parsedPs
      }
    } catch (psErr: unknown) {
      if (isSignalAborted(callOpts.signal)) return fallback
      if (customPs === undefined) {
        reportPetUnexpectedFallback('windows-known-folder-ps', psErr, CHILD_KILL_CODES)
      }
    }

    const regValue = REGISTRY_VALUE_BY_FOLDER[folder]
    const customReg = callOpts.runRegQuery ?? this.options.runRegQuery
    const runReg = customReg ?? (async (valName: RegistryShellValueName, sig?: AbortSignal) => {
      const { stdout } = await execFileAsync(
        'cmd.exe',
        [...buildRegQueryUtf16CmdArgs(valName)],
        { timeout, signal: sig, windowsHide: true, windowsVerbatimArguments: true, encoding: 'buffer' },
      )
      return decodeWindowsRegQueryStdout(stdout)
    })

    try {
      const regOut = await runReg(regValue, callOpts.signal)
      const envVars = callOpts.env ?? this.options.env ?? process.env
      const parsedReg = parseWindowsUserShellFolderOutput(regOut, regValue, envVars)
      if (
        parsedReg !== undefined
        && await this.verifyCandidatePath(parsedReg, customReg === undefined, callOpts.pathExists)
      ) {
        if (useCache && !isSignalAborted(callOpts.signal)) this.knownFolderCache.set(folder, parsedReg)
        return parsedReg
      }
    } catch (regErr: unknown) {
      if (isSignalAborted(callOpts.signal)) return fallback
      if (customReg === undefined) {
        reportPetUnexpectedFallback('windows-known-folder-reg', regErr, CHILD_KILL_CODES)
      }
      return fallback
    }
    return fallback
  }

  /** Resolve the owner's `Desktop` directory using this environment instance. */
  resolveDefaultDesktopDir(signalOrOptions?: AbortSignal | WindowsKnownFolderResolverOptions): Promise<string> {
    return this.resolveKnownFolder('Desktop', signalOrOptions)
  }

  /** Resolve the owner's `MyDocuments` directory using this environment instance. */
  resolveDefaultDocumentsDir(signalOrOptions?: AbortSignal | WindowsKnownFolderResolverOptions): Promise<string> {
    return this.resolveKnownFolder('MyDocuments', signalOrOptions)
  }

  /** Resolve the default `Avenlo大肥鱼仓库` warehouse path inside `MyDocuments` asynchronously. */
  async resolveDefaultWarehouseDir(
    signalOrOptions?: AbortSignal | WindowsKnownFolderResolverOptions,
    isRestricted?: (candidatePath: string) => boolean,
  ): Promise<string> {
    const callOpts = normalizeResolverOptions(signalOrOptions)
    const baseHome = callOpts.homeDir ?? this.options.homeDir ?? homedir()
    const fallback = normalize(join(baseHome, 'Documents', DEFAULT_PET_WAREHOUSE_FOLDER_NAME))
    const docsDir = await this.resolveDefaultDocumentsDir(callOpts)
    const candidate = normalize(join(docsDir, DEFAULT_PET_WAREHOUSE_FOLDER_NAME))
    return isSafeWarehouseCandidate(candidate, isRestricted) ? candidate : fallback
  }

  /** Synchronously resolve `Avenlo大肥鱼仓库` using `homeDirectory` or this instance's warmed `MyDocuments` cache. */
  resolveDefaultWarehouseDirSync(
    homeDirectory?: string,
    isRestricted?: (candidatePath: string) => boolean,
  ): string {
    if (homeDirectory !== undefined) {
      return join(homeDirectory, 'Documents', DEFAULT_PET_WAREHOUSE_FOLDER_NAME)
    }
    const cachedDocs = this.knownFolderCache.get('MyDocuments')
    if (cachedDocs !== undefined) {
      const candidate = normalize(join(cachedDocs, DEFAULT_PET_WAREHOUSE_FOLDER_NAME))
      if (isSafeWarehouseCandidate(candidate, isRestricted)) return candidate
    }
    return join(this.options.homeDir ?? homedir(), 'Documents', DEFAULT_PET_WAREHOUSE_FOLDER_NAME)
  }

  /**
   * Probe Windows cloud-placeholder status (`'local' | 'placeholder' | 'unverified'`) without reading
   * file contents. Throws immediately when `signal` is aborted; fails closed (`'unverified'`) on Windows
   * when an existing file's attribute probe fails or times out.
   */
  probeCloudPlaceholderStatus(
    filePath: string,
    statHint?: CloudPlaceholderStatHint,
    signal?: AbortSignal,
  ): Promise<WindowsCloudPlaceholderStatus> {
    return this.cloudProber.probeCloudPlaceholderStatus(filePath, statHint, signal)
  }

  /**
   * Return `true` when `filePath` is a Windows cloud-only placeholder OR an unverified existing Windows
   * file whose attribute probe timed out/failed (fail-closed zero-hydration guard). Throws on `AbortSignal`.
   */
  isCloudPlaceholder(
    filePath: string,
    statHint?: CloudPlaceholderStatHint,
    signal?: AbortSignal,
  ): Promise<boolean> {
    return this.cloudProber.isCloudPlaceholder(filePath, statHint, signal)
  }
}

/**
 * Resolve a Windows KnownFolder (`Desktop` or `MyDocuments`). When `env` is omitted, executes
 * as a pure one-off lookup without retaining any module-level mutable cache.
 */
export function resolveWindowsKnownFolder(
  folder: WindowsKnownFolder,
  signalOrOptions?: AbortSignal | WindowsKnownFolderResolverOptions,
  env?: WindowsDesktopEnvironment,
): Promise<string> {
  if (env !== undefined) return env.resolveKnownFolder(folder, signalOrOptions)
  const opts = normalizeResolverOptions(signalOrOptions)
  return new WindowsDesktopEnvironment().resolveKnownFolder(folder, { ...opts, useCache: false })
}

/** Resolve the user's real `Desktop` directory, honoring OneDrive / KnownFolder redirection on Windows. */
export function resolveDefaultDesktopDir(
  signalOrOptions?: AbortSignal | WindowsKnownFolderResolverOptions,
  env?: WindowsDesktopEnvironment,
): Promise<string> {
  return resolveWindowsKnownFolder('Desktop', signalOrOptions, env)
}

/** Resolve the user's real `MyDocuments` directory, honoring OneDrive / KnownFolder redirection on Windows. */
export function resolveDefaultDocumentsDir(
  signalOrOptions?: AbortSignal | WindowsKnownFolderResolverOptions,
  env?: WindowsDesktopEnvironment,
): Promise<string> {
  return resolveWindowsKnownFolder('MyDocuments', signalOrOptions, env)
}

/**
 * Asynchronously resolve the default `Avenlo大肥鱼仓库` path inside the owner's real `MyDocuments`
 * folder, falling back safely to `join(homedir(), 'Documents', 'Avenlo大肥鱼仓库')` on restricted paths.
 */
export function resolveDefaultWarehouseDir(
  signalOrOptions?: AbortSignal | WindowsKnownFolderResolverOptions,
  isRestricted?: (candidatePath: string) => boolean,
  env?: WindowsDesktopEnvironment,
): Promise<string> {
  if (env !== undefined) return env.resolveDefaultWarehouseDir(signalOrOptions, isRestricted)
  const opts = normalizeResolverOptions(signalOrOptions)
  return new WindowsDesktopEnvironment().resolveDefaultWarehouseDir({ ...opts, useCache: false }, isRestricted)
}

/**
 * Synchronously resolve the default `Avenlo大肥鱼仓库` directory using an explicit `homeDirectory`
 * override, or `env`'s warmed `MyDocuments` cache when an instance is supplied.
 */
export function resolveDefaultWarehouseDirSync(
  homeDirectory?: string,
  isRestricted?: (candidatePath: string) => boolean,
  env?: WindowsDesktopEnvironment,
): string {
  if (env !== undefined) return env.resolveDefaultWarehouseDirSync(homeDirectory, isRestricted)
  if (homeDirectory !== undefined) {
    return join(homeDirectory, 'Documents', DEFAULT_PET_WAREHOUSE_FOLDER_NAME)
  }
  return join(homedir(), 'Documents', DEFAULT_PET_WAREHOUSE_FOLDER_NAME)
}

/**
 * Detect whether `filePath` is an unhydrated Windows cloud placeholder (or fail-closed unverified
 * existing Windows file on probe timeout/failure) without opening file data streams.
 * Throws immediately when `signal` is aborted; retains zero module-level state when `env` is omitted.
 */
export function isWindowsCloudPlaceholder(
  filePath: string,
  statHint?: CloudPlaceholderStatHint,
  signal?: AbortSignal,
  env?: WindowsDesktopEnvironment,
): Promise<boolean> {
  return (env ?? new WindowsDesktopEnvironment()).isCloudPlaceholder(filePath, statHint, signal)
}
