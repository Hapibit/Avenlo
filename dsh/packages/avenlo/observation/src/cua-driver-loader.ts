/**
 * Lazy runtime loader for optional `@trycua/cua-driver@0.28.0` native bindings.
 * Resolves standard `import('@trycua/cua-driver')` in packaged/linked runtimes and falls back
 * to upward `node_modules/.pnpm` lookup in unlinked workspace dev/test trees without touching
 * `packages/experimental/*` or hardcoding local paths.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ObservationError } from './types.ts'
import type { CuaDriverInstance, CuaDriverModule } from './types.ts'
import { reportObservationUnexpectedFallback } from './ui-tree-utils.ts'

const CUA_DRIVER_PACKAGE_SPECIFIER = '@trycua/cua-driver'
const PNPM_CUA_DRIVER_ENTRY_RE = /^@trycua\+cua-driver@0\.28\.0/u
const ASAR_SEGMENT_RE = /([\\/])app\.asar(?=[\\/])/u
const KOFFI_PACKAGE_SPECIFIER = 'koffi'
const PNPM_KOFFI_ENTRY_RE = /^koffi@3\.1\.1(?:_|$)/u
/** Win32 `DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2` sentinel handle (`(DPI_AWARENESS_CONTEXT)-4`). */
export const WIN32_DPI_AWARENESS_CONTEXT_PER_MONITOR_V2 = -4

let processDpiAwarenessAttempted = false

/** Structural `koffi` native FFI library handle interface. */
export interface KoffiDllLike {
  func(name: string, ret: string, args: readonly string[]): (...callArgs: unknown[]) => unknown
}

/** Structural `koffi@3.1.1` FFI module surface loaded lazily on `win32`. */
export interface KoffiModuleLike {
  load(dll: string): KoffiDllLike
  struct?(name: string, fields: Record<string, string>): unknown
  pointer?(type: unknown): unknown
}

/** Options configuring {@link loadWin32KoffiModule}. */
export interface LoadWin32KoffiOptions {
  /** Optional starting directory for upward `node_modules/.pnpm` fallback traversal. */
  readonly startDir?: string | undefined
  /** Optional override for the direct `require('koffi')` step (for unit tests). */
  readonly directRequire?: ((specifier: string) => unknown) | undefined
}

/** Options configuring {@link loadCuaDriverModule} and {@link createCuaDriver}. */
export interface LoadCuaDriverOptions {
  /** Explicit test/host loader injection seam bypassing dynamic module resolution. */
  readonly loadCuaDriver?: (() => Promise<CuaDriverModule>) | undefined
  /** Optional starting directory for upward `node_modules/.pnpm` fallback traversal. */
  readonly startDir?: string | undefined
  /** Optional override for the direct `@trycua/cua-driver` import step (for unit tests). */
  readonly directImport?: (() => Promise<unknown>) | undefined
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return (typeof value === 'object' || typeof value === 'function') && value !== null
}

/**
 * Runtime structural validator for `@trycua/cua-driver@0.28.0` exports.
 * @param candidate - Loaded module namespace object.
 * @returns `true` when `candidate` exposes `CuaDriver.create`, `ActionTarget`, `ClickPosition`, and `InputDeliveryMode`.
 */
export function isCuaDriverModule(candidate: unknown): candidate is CuaDriverModule {
  if (!isObjectRecord(candidate)) return false
  const driver = Reflect.get(candidate, 'CuaDriver')
  const actionTarget = Reflect.get(candidate, 'ActionTarget')
  const clickPosition = Reflect.get(candidate, 'ClickPosition')
  const deliveryMode = Reflect.get(candidate, 'InputDeliveryMode')
  return isObjectRecord(driver)
    && typeof Reflect.get(driver, 'create') === 'function'
    && isObjectRecord(actionTarget)
    && isObjectRecord(clickPosition)
    && isObjectRecord(deliveryMode)
}

function walkUpPnpmPackageEntry(
  startDir: string,
  entryPattern: RegExp,
  relativeParts: readonly string[],
): string | undefined {
  let cursor = resolve(startDir)
  while (true) {
    const pnpmDir = join(cursor, 'node_modules', '.pnpm')
    if (existsSync(pnpmDir)) {
      let entries: string[]
      try {
        entries = readdirSync(pnpmDir)
      } catch {
        entries = []
      }
      const matches = entries.filter(entry => entryPattern.test(entry)).sort()
      for (const matched of matches) {
        const candidate = resolve(pnpmDir, matched, 'node_modules', ...relativeParts)
        if (existsSync(candidate)) {
          return candidate
        }
      }
    }
    if (existsSync(join(cursor, 'pnpm-workspace.yaml')) || existsSync(join(cursor, '.git'))) {
      return undefined
    }
    const parent = dirname(cursor)
    if (parent === cursor) {
      return undefined
    }
    cursor = parent
  }
}

/**
 * Runtime structural validator for `koffi@3.1.1` FFI exports.
 * @param candidate - Loaded CommonJS module object.
 * @returns `true` when `candidate` exposes `load`.
 */
export function isKoffiModule(candidate: unknown): candidate is KoffiModuleLike {
  if (!isObjectRecord(candidate)) return false
  return typeof Reflect.get(candidate, 'load') === 'function'
}

/**
 * Walk upward from `startDir` (stopping at repository root `pnpm-workspace.yaml` or `.git`)
 * to locate `koffi@3.1.1*` inside `node_modules/.pnpm` when workspace linking is absent.
 * Never traverses `packages/experimental/*`.
 * @param startDir - Directory from which upward traversal begins.
 * @returns Absolute path to `koffi/index.cjs`, or `undefined` if not found.
 */
export function resolveKoffiWorkspaceEntry(
  startDir: string = dirname(fileURLToPath(import.meta.url)),
): string | undefined {
  return walkUpPnpmPackageEntry(startDir, PNPM_KOFFI_ENTRY_RE, ['koffi', 'index.cjs'])
}

/**
 * Lazily load the optional `koffi@3.1.1` Win32 FFI binding without top-level static imports:
 * 1. Direct `createRequire(import.meta.url)('koffi')` (works in linked & packaged `.msi` runtimes);
 * 2. On `MODULE_NOT_FOUND`, upward `node_modules/.pnpm/koffi@3.1.1*` lookup (for dev & Vitest).
 * @param options - Optional directory and `directRequire` test seams.
 * @returns Validated {@link KoffiModuleLike}, or `null` when unavailable.
 */
export function loadWin32KoffiModule(options: LoadWin32KoffiOptions = {}): KoffiModuleLike | null {
  const req = createRequire(import.meta.url)
  const requireFn = options.directRequire ?? ((id: string): unknown => req(id))
  try {
    const direct: unknown = requireFn(KOFFI_PACKAGE_SPECIFIER)
    if (isKoffiModule(direct)) {
      return direct
    }
  } catch (error: unknown) {
    const code = (error as { readonly code?: unknown } | null)?.code
    if (code !== undefined && code !== 'MODULE_NOT_FOUND' && code !== 'ERR_MODULE_NOT_FOUND') {
      return null
    }
  }

  const workspaceEntry = resolveKoffiWorkspaceEntry(options.startDir)
  if (workspaceEntry === undefined) {
    return null
  }
  try {
    const loaded: unknown = req(workspaceEntry)
    return isKoffiModule(loaded) ? loaded : null
  } catch {
    return null
  }
}

/**
 * Promote the current Windows process to Per-Monitor DPI Awareness v2 so `GetSystemMetrics`,
 * `GetCursorPos`, `SendInput`, and `BitBlt` operate in the same physical coordinate space as
 * `@trycua/cua-driver` window bounds on HiDPI multi-monitor displays.
 * Falls back to `SetProcessDPIAware()` on older Windows builds and ignores `0` when the host
 * (e.g. Electron) has already locked process DPI awareness.
 * @param user32 - Loaded `user32.dll` handle from `koffi`.
 * @param options - Optional cache bypass for deterministic unit testing with mock DLL handles.
 * @returns `true` if a DPI awareness Win32 call succeeded or returned a non-zero status.
 */
export function ensureWin32PerMonitorDpiAwareness(
  user32: KoffiDllLike,
  options: { readonly bypassCache?: boolean } = {},
): boolean {
  if (!options.bypassCache && processDpiAwarenessAttempted) return true
  if (!options.bypassCache) processDpiAwarenessAttempted = true
  let contextApplied = false
  try {
    const setDpiCtx = user32.func('SetProcessDpiAwarenessContext', 'int', ['intptr'])
    const raw = setDpiCtx(WIN32_DPI_AWARENESS_CONTEXT_PER_MONITOR_V2)
    contextApplied = typeof raw === 'number' ? raw !== 0 : Boolean(raw)
  } catch {
    contextApplied = false
  }
  if (contextApplied) return true
  try {
    const setDpiAware = user32.func('SetProcessDPIAware', 'int', [])
    const raw = setDpiAware()
    return typeof raw === 'number' ? raw !== 0 : Boolean(raw)
  } catch {
    return false
  }
}

/**
 * Convenience helper initializing Per-Monitor DPI Awareness v2 on Windows using `loadWin32KoffiModule`.
 * Safe no-op on non-Windows platforms or when `koffi` is unavailable.
 * @param options - Optional directory and `directRequire` test seams passed to `loadWin32KoffiModule`.
 * @returns `true` if DPI awareness initialization was invoked cleanly.
 */
export function ensureCurrentProcessDpiAware(options: LoadWin32KoffiOptions = {}): boolean {
  if (process.platform !== 'win32') return false
  const bypassCache = options.directRequire !== undefined || options.startDir !== undefined
  if (!bypassCache && processDpiAwarenessAttempted) return true
  const koffi = loadWin32KoffiModule(options)
  if (koffi === null) return false
  try {
    return ensureWin32PerMonitorDpiAwareness(koffi.load('user32.dll'), { bypassCache })
  } catch {
    return false
  }
}

/**
 * Walk upward from `startDir` (stopping at repository root `pnpm-workspace.yaml` or `.git`)
 * to locate `@trycua+cua-driver@0.28.0*` inside `node_modules/.pnpm` when workspace linking is absent.
 * Never traverses `packages/experimental/*`.
 * @param startDir - Directory from which upward traversal begins.
 * @returns Absolute path to `dist/index.js`, or `undefined` if not found.
 */
export function resolveCuaDriverWorkspaceEntry(
  startDir: string = dirname(fileURLToPath(import.meta.url)),
): string | undefined {
  return walkUpPnpmPackageEntry(startDir, PNPM_CUA_DRIVER_ENTRY_RE, ['@trycua', 'cua-driver', 'dist', 'index.js'])
}

/**
 * Translate a path inside an Electron `app.asar` archive to its sibling `app.asar.unpacked`
 * filesystem path when that unpacked target exists on disk.
 * @param candidate - Candidate file or directory path.
 * @returns Unpacked filesystem path when `candidate` lies inside `app.asar` and exists unpacked; otherwise `undefined`.
 */
function toAsarUnpackedPath(candidate: string): string | undefined {
  if (!ASAR_SEGMENT_RE.test(candidate)) {
    return undefined
  }
  const unpacked = candidate.replace(ASAR_SEGMENT_RE, '$1app.asar.unpacked')
  return existsSync(unpacked) ? unpacked : undefined
}

function readCuaDriverPackageEntryRelative(pkgJsonPath: string): string {
  try {
    const parsed: unknown = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
    if (!isObjectRecord(parsed)) {
      return './dist/index.js'
    }
    const exportsField = Reflect.get(parsed, 'exports')
    if (isObjectRecord(exportsField)) {
      const rootExport = Reflect.get(exportsField, '.')
      if (typeof rootExport === 'string' && rootExport.length > 0) {
        return rootExport
      }
      if (isObjectRecord(rootExport)) {
        const importEntry = Reflect.get(rootExport, 'import')
        if (typeof importEntry === 'string' && importEntry.length > 0) {
          return importEntry
        }
        const defaultEntry = Reflect.get(rootExport, 'default')
        if (typeof defaultEntry === 'string' && defaultEntry.length > 0) {
          return defaultEntry
        }
      }
    }
    const mainField = Reflect.get(parsed, 'main')
    if (typeof mainField === 'string' && mainField.length > 0) {
      return mainField
    }
  } catch (error) {
    // Fall back to the canonical package entry when package.json cannot be parsed.
    reportObservationUnexpectedFallback('cua-driver package.json parse fallback', error, 'fs')
  }
  return './dist/index.js'
}

/**
 * Walk upward from `startDir` (stopping at `pnpm-workspace.yaml`, `.git`, `dsh`, or `app.asar` root)
 * looking for `node_modules/@trycua/cua-driver/package.json` inside an Electron `app.asar` archive
 * and resolve its sibling `app.asar.unpacked` entry path when present on disk.
 * @param startDir - Directory from which upward traversal begins.
 * @returns Unpacked absolute entry path inside `app.asar.unpacked`, or `undefined`.
 */
function resolveCuaDriverAsarUnpackedEntry(
  startDir: string = dirname(fileURLToPath(import.meta.url)),
): string | undefined {
  let cursor = resolve(startDir)
  while (true) {
    const pkgDir = join(cursor, 'node_modules', '@trycua', 'cua-driver')
    const pkgJsonPath = join(pkgDir, 'package.json')
    if (existsSync(pkgJsonPath)) {
      if (!ASAR_SEGMENT_RE.test(pkgJsonPath)) {
        return undefined
      }
      const entryRelative = readCuaDriverPackageEntryRelative(pkgJsonPath)
      return toAsarUnpackedPath(resolve(pkgDir, entryRelative))
    }
    if (
      basename(cursor) === 'dsh'
      || basename(cursor) === 'app.asar'
      || existsSync(join(cursor, 'pnpm-workspace.yaml'))
      || existsSync(join(cursor, '.git'))
    ) {
      return undefined
    }
    const parent = dirname(cursor)
    if (parent === cursor) {
      return undefined
    }
    cursor = parent
  }
}

/**
 * Load the optional `@trycua/cua-driver@0.28.0` module using:
 * 1. Explicit `options.loadCuaDriver` injection seam (when supplied);
 * 2. Direct `app.asar.unpacked` resolution when running from a packaged Electron `app.asar` archive;
 * 3. Direct dynamic `import('@trycua/cua-driver')`;
 * 4. Upward `node_modules/.pnpm/@trycua+cua-driver@0.28.0*` fallback.
 * @param options - Optional loader seam and directory override.
 * @returns Validated {@link CuaDriverModule}.
 * @throws {ObservationError} with code `ACTION_DRIVER_UNAVAILABLE` when no valid driver module can be loaded.
 */
export async function loadCuaDriverModule(options: LoadCuaDriverOptions = {}): Promise<CuaDriverModule> {
  if (options.loadCuaDriver !== undefined) {
    const injected: unknown = await options.loadCuaDriver()
    if (!isCuaDriverModule(injected)) {
      throw new ObservationError(
        'ACTION_DRIVER_UNAVAILABLE',
        'observation: 注入的 @trycua/cua-driver 模块缺少必需导出接口',
      )
    }
    return injected
  }

  const unpackedAsarEntry = resolveCuaDriverAsarUnpackedEntry(options.startDir)
  let unpackedError: unknown
  if (unpackedAsarEntry !== undefined) {
    try {
      const unpackedLoaded: unknown = await import(pathToFileURL(unpackedAsarEntry).href)
      if (isCuaDriverModule(unpackedLoaded)) {
        return unpackedLoaded
      }
      unpackedError = new Error('Unpacked @trycua/cua-driver module missing expected runtime exports')
    } catch (error: unknown) {
      unpackedError = error
    }
  }

  let directError: unknown
  try {
    const direct: unknown = options.directImport !== undefined
      ? await options.directImport()
      : await import(CUA_DRIVER_PACKAGE_SPECIFIER)
    if (isCuaDriverModule(direct)) {
      return direct
    }
    directError = new Error('Direct @trycua/cua-driver module missing expected runtime exports')
  } catch (error: unknown) {
    directError = error
  }

  const workspaceEntry = resolveCuaDriverWorkspaceEntry(options.startDir)
  if (workspaceEntry !== undefined) {
    try {
      const loaded: unknown = await import(pathToFileURL(workspaceEntry).href)
      if (isCuaDriverModule(loaded)) {
        return loaded
      }
    } catch (fallbackError: unknown) {
      throw new ObservationError(
        'ACTION_DRIVER_UNAVAILABLE',
        `observation: 无法加载 @trycua/cua-driver@0.28.0：${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`,
        { cause: fallbackError },
      )
    }
  }

  const primaryError = unpackedError ?? directError
  const detail = primaryError instanceof Error ? primaryError.message : String(primaryError)
  throw new ObservationError(
    'ACTION_DRIVER_UNAVAILABLE',
    `observation: 当前环境未安装或无法加载可选依赖 @trycua/cua-driver@0.28.0（${detail}）`,
    primaryError instanceof Error ? { cause: primaryError } : undefined,
  )
}

/**
 * Convenience helper loading `@trycua/cua-driver` and instantiating a default `CuaDriverInstance`.
 * @param options - Optional loader seam and directory override.
 * @returns Initialized module + driver pair.
 */
export async function createCuaDriver(
  options: LoadCuaDriverOptions = {},
): Promise<{ readonly mod: CuaDriverModule; readonly driver: CuaDriverInstance }> {
  const mod = await loadCuaDriverModule(options)
  const driver = mod.CuaDriver.create(undefined)
  return { mod, driver }
}
