/**
 * Atomic file persistence (`0o600` temp + rename) for global computer observation and Tier-2 control settings.
 * Stores `{ format: 1, enableControl, ambientEnabled }` at `$DSH_HOME/avenlo/observation/settings.json`
 * (falling back to `~/.dsh/avenlo/observation/settings.json`).
 * @module @deepseek-ai/dsh-avenlo-observation/src/settings-store
 */

import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

/** Schema version tag persisted in `settings.json`. */
export const OBSERVATION_SETTINGS_FORMAT = 1

const DSH_HOME_DIR_NAME = '.dsh'
const DSH_HOME_ENV = 'DSH_HOME'
const SETTINGS_FILE_MODE = 0o600
const SETTINGS_DIR_MODE = 0o700
const WINDOWS_TRANSIENT_RENAME_ERRORS: ReadonlySet<string> = new Set(['EACCES', 'EBUSY', 'EPERM'])
const WINDOWS_RENAME_RETRY_INITIAL_MS = 20
const WINDOWS_RENAME_RETRY_MAX_MS = 200
const WINDOWS_RENAME_RETRY_LIMIT = 8

/** Persisted JSON document stored at `$DSH_HOME/avenlo/observation/settings.json`. */
export interface ObservationSettingsDocument {
  /** Monotonic schema version (`1`). */
  readonly format: typeof OBSERVATION_SETTINGS_FORMAT
  /** Whether Tier-2 desktop mouse/keyboard control (`avenlo_observe_act`) is enabled. */
  readonly enableControl: boolean
  /** Whether L0 zero-token local ambient foreground rhythm sensing is enabled. */
  readonly ambientEnabled: boolean
  /** Optional HTTP/OpenAI-vision-compatible Vision Grounder sidecar endpoint URL (disabled when omitted/empty). */
  readonly groundingEndpoint?: string
  /** Optional model identifier forwarded to the Vision Grounder sidecar. */
  readonly groundingModel?: string
  /** Optional preference enabling Ghost Spotlight / Desktop Pet Co-Driving lease (defaults to `true` when omitted). */
  readonly coDriveEnabled?: boolean
  /** Optional preference enabling Ghost Spotlight visual target highlight overlay (defaults to `true` when omitted). */
  readonly spotlightEnabled?: boolean
}

/** Initial fallback values derived from validated plugin `Config` when `settings.json` is absent. */
export interface ObservationSettingsDefaults {
  /** Default `enableControl` flag when no persisted settings file exists (`false`). */
  readonly enableControl?: boolean
  /** Default `ambientEnabled` flag when no persisted settings file exists (`false`). */
  readonly ambientEnabled?: boolean
  /** Default Vision Grounder sidecar endpoint URL. */
  readonly groundingEndpoint?: string
  /** Default Vision Grounder model name. */
  readonly groundingModel?: string
  /** Default Co-Driving preference. */
  readonly coDriveEnabled?: boolean
  /** Default Ghost Spotlight overlay preference. */
  readonly spotlightEnabled?: boolean
}

/** Resolved runtime feature settings with explicit defaults applied for optional fields. */
export interface ResolvedObservationFeatureSettings {
  readonly enableControl: boolean
  readonly ambientEnabled: boolean
  readonly groundingEndpoint: string
  readonly groundingModel: string
  readonly coDriveEnabled: boolean
  readonly spotlightEnabled: boolean
}

/**
 * Resolve optional feature flags on {@link ObservationSettingsDocument} with safe defaults
 * (`groundingEndpoint: ''`, `groundingModel: ''`, `coDriveEnabled: true`, `spotlightEnabled: true`).
 * @param doc - Persisted or fallback settings document.
 * @returns Fully populated feature settings view.
 */
export function resolveObservationFeatureSettings(
  doc: ObservationSettingsDocument,
): ResolvedObservationFeatureSettings {
  return {
    enableControl: doc.enableControl,
    ambientEnabled: doc.ambientEnabled,
    groundingEndpoint: doc.groundingEndpoint ?? '',
    groundingModel: doc.groundingModel ?? '',
    coDriveEnabled: doc.coDriveEnabled ?? true,
    spotlightEnabled: doc.spotlightEnabled ?? true,
  }
}

/** Filesystem path overrides accepted by {@link ObservationSettingsStore} and {@link resolveObservationSettingsPath}. */
export interface ObservationSettingsStoreOptions {
  /** Explicit `$DSH_HOME` directory override. */
  readonly dshHome?: string
  /** Environment dictionary inspected for `DSH_HOME` (defaults to `process.env`). */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Explicit full path to `settings.json` used by isolated unit tests. */
  readonly filePath?: string
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function expandHomePrefix(rawPath: string): string {
  if (rawPath === '~') return homedir()
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return join(homedir(), rawPath.slice(2))
  }
  return rawPath
}

function isTransientWindowsRenameError(error: unknown): boolean {
  if (process.platform !== 'win32') return false
  const code = (error as NodeJS.ErrnoException | null)?.code ?? ''
  return WINDOWS_TRANSIENT_RENAME_ERRORS.has(code)
}

async function renameAtomicTemp(tempPath: string, targetPath: string): Promise<void> {
  let delayMs = WINDOWS_RENAME_RETRY_INITIAL_MS
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(tempPath, targetPath)
      return
    } catch (error: unknown) {
      if (!isTransientWindowsRenameError(error) || attempt >= WINDOWS_RENAME_RETRY_LIMIT) {
        throw error
      }
    }
    await new Promise<void>((done) => { setTimeout(done, delayMs) })
    delayMs = Math.min(delayMs * 2, WINDOWS_RENAME_RETRY_MAX_MS)
  }
}

async function writeSettingsFileAtomic(targetPath: string, content: string): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true, mode: SETTINGS_DIR_MODE })
  const tempPath = `${targetPath}.${String(process.pid)}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await writeFile(tempPath, content, { encoding: 'utf8', mode: SETTINGS_FILE_MODE, flag: 'wx' })
    if (process.platform !== 'win32') {
      await chmod(tempPath, SETTINGS_FILE_MODE)
    }
    await renameAtomicTemp(tempPath, targetPath)
  } catch (error: unknown) {
    await rm(tempPath, { force: true })
    throw error
  }
}

/**
 * Resolve the absolute path to `$DSH_HOME/avenlo/observation/settings.json` following `home-paths` precedence:
 * explicit `filePath`, explicit `dshHome`, non-blank `$DSH_HOME`, then `~/.dsh`.
 * @param options - Optional home directory, environment map, or file path override.
 * @returns Normalized absolute path to `settings.json`.
 */
export function resolveObservationSettingsPath(options: ObservationSettingsStoreOptions = {}): string {
  if (options.filePath !== undefined && options.filePath.trim().length > 0) {
    return resolve(expandHomePrefix(options.filePath.trim()))
  }
  const env = options.env ?? process.env
  const configuredHome = options.dshHome !== undefined && options.dshHome.trim().length > 0
    ? options.dshHome.trim()
    : undefined
  const envHome = env[DSH_HOME_ENV]
  const rootRaw = configuredHome
    ?? (envHome !== undefined && envHome.trim().length > 0 ? envHome.trim() : join(homedir(), DSH_HOME_DIR_NAME))
  const resolvedRoot = resolve(expandHomePrefix(rootRaw))
  return join(resolvedRoot, 'avenlo', 'observation', 'settings.json')
}

function normalizeOptionalHttpUrl(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  const parsed = new URL(trimmed)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('groundingEndpoint must use http or https protocol')
  }
  return parsed.toString()
}

/**
 * Strictly validate raw UTF-8 JSON content read from `settings.json`.
 * Rejects non-objects, unknown format versions, and invalid field types by returning `null`
 * so callers safely fall back to closed defaults.
 * @param raw - Raw UTF-8 text read from disk.
 * @returns Validated {@link ObservationSettingsDocument}, or `null` when malformed or invalid.
 */
export function parseObservationSettingsJson(raw: string): ObservationSettingsDocument | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isPlainObject(parsed)) return null
  if (parsed.format !== OBSERVATION_SETTINGS_FORMAT) return null
  if (typeof parsed.enableControl !== 'boolean' || typeof parsed.ambientEnabled !== 'boolean') {
    return null
  }

  let groundingEndpoint: string | undefined
  if (parsed.groundingEndpoint !== undefined) {
    if (typeof parsed.groundingEndpoint !== 'string') return null
    try {
      groundingEndpoint = normalizeOptionalHttpUrl(parsed.groundingEndpoint)
    } catch {
      return null
    }
  }

  let groundingModel: string | undefined
  if (parsed.groundingModel !== undefined) {
    if (typeof parsed.groundingModel !== 'string') return null
    const trimmed = parsed.groundingModel.trim()
    if (trimmed.length > 0) {
      groundingModel = trimmed
    }
  }

  if (parsed.coDriveEnabled !== undefined && typeof parsed.coDriveEnabled !== 'boolean') {
    return null
  }
  if (parsed.spotlightEnabled !== undefined && typeof parsed.spotlightEnabled !== 'boolean') {
    return null
  }

  return {
    format: OBSERVATION_SETTINGS_FORMAT,
    enableControl: parsed.enableControl,
    ambientEnabled: parsed.ambientEnabled,
    ...(groundingEndpoint === undefined ? {} : { groundingEndpoint }),
    ...(groundingModel === undefined ? {} : { groundingModel }),
    ...(typeof parsed.coDriveEnabled === 'boolean' ? { coDriveEnabled: parsed.coDriveEnabled } : {}),
    ...(typeof parsed.spotlightEnabled === 'boolean' ? { spotlightEnabled: parsed.spotlightEnabled } : {}),
  }
}

/**
 * Serialized reader/writer for `$DSH_HOME/avenlo/observation/settings.json` with strict JSON validation,
 * fail-closed defaults on corruption, and `0o600` temp-plus-rename atomic writes.
 */
export class ObservationSettingsStore {
  private cached: ObservationSettingsDocument = {
    format: OBSERVATION_SETTINGS_FORMAT,
    enableControl: false,
    ambientEnabled: false,
  }

  private writeQueue: Promise<void> = Promise.resolve()
  private loadedFromDisk = false

  /**
   * Create a settings store targeting `$DSH_HOME/avenlo/observation/settings.json`.
   * @param options - Optional `$DSH_HOME`, environment, or file path overrides.
   */
  constructor(private readonly options: ObservationSettingsStoreOptions = {}) {}

  /**
   * Return the resolved path of `settings.json`.
   * @returns Normalized absolute path.
   */
  filePath(): string {
    return resolveObservationSettingsPath(this.options)
  }

  /**
   * Return whether `load()` observed a valid persisted `settings.json` file on disk.
   * @returns `true` when valid persisted settings were loaded or saved in this process.
   */
  hasPersistedSettings(): boolean {
    return this.loadedFromDisk
  }

  /**
   * Return the latest in-memory settings document.
   * @returns Current {@link ObservationSettingsDocument}.
   */
  current(): ObservationSettingsDocument {
    return this.cached
  }

  /**
   * Load `settings.json` from disk, falling back to `defaults` (`false`) when absent (`ENOENT`)
   * and failing closed (`false`) if the file is unreadable or fails strict JSON schema validation.
   * @param defaults - Config-supplied fallback booleans used only when `settings.json` does not exist yet.
   * @returns Resolved {@link ObservationSettingsDocument}.
   */
  async load(defaults: ObservationSettingsDefaults = {}): Promise<ObservationSettingsDocument> {
    let defaultEndpoint: string | undefined
    if (defaults.groundingEndpoint !== undefined) {
      try {
        defaultEndpoint = normalizeOptionalHttpUrl(defaults.groundingEndpoint)
      } catch {
        defaultEndpoint = undefined
      }
    }
    const defaultModel = defaults.groundingModel !== undefined && defaults.groundingModel.trim().length > 0
      ? defaults.groundingModel.trim()
      : undefined
    const fallbackOnMissing: ObservationSettingsDocument = {
      format: OBSERVATION_SETTINGS_FORMAT,
      enableControl: defaults.enableControl === true,
      ambientEnabled: defaults.ambientEnabled === true,
      ...(defaultEndpoint === undefined ? {} : { groundingEndpoint: defaultEndpoint }),
      ...(defaultModel === undefined ? {} : { groundingModel: defaultModel }),
      ...(typeof defaults.coDriveEnabled === 'boolean' ? { coDriveEnabled: defaults.coDriveEnabled } : {}),
      ...(typeof defaults.spotlightEnabled === 'boolean' ? { spotlightEnabled: defaults.spotlightEnabled } : {}),
    }
    const failClosed: ObservationSettingsDocument = {
      format: OBSERVATION_SETTINGS_FORMAT,
      enableControl: false,
      ambientEnabled: false,
    }
    let raw: string
    try {
      raw = await readFile(this.filePath(), 'utf8')
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        this.loadedFromDisk = false
        this.cached = fallbackOnMissing
        return fallbackOnMissing
      }
      this.loadedFromDisk = false
      this.cached = failClosed
      return failClosed
    }
    const validated = parseObservationSettingsJson(raw)
    if (validated === null) {
      this.loadedFromDisk = false
      this.cached = failClosed
      return failClosed
    }
    this.loadedFromDisk = true
    this.cached = validated
    return validated
  }

  /**
   * Atomically persist a settings document state with mode `0o600`.
   * @param next - Desired settings flags and optional feature configuration.
   * @returns Persisted {@link ObservationSettingsDocument}.
   */
  async save(
    next: Omit<ObservationSettingsDocument, 'format'>,
  ): Promise<ObservationSettingsDocument> {
    return this.update(next)
  }

  /**
   * Atomically persist a partial settings patch via `0o600` temp + rename
   * before committing the updated state into memory (strict persist-first).
   * @param patch - Partial settings update.
   * @returns Updated {@link ObservationSettingsDocument} after disk commit.
   */
  async update(
    patch: Partial<Omit<ObservationSettingsDocument, 'format'>>,
  ): Promise<ObservationSettingsDocument> {
    const runWrite = async (): Promise<ObservationSettingsDocument> => {
      const nextEndpoint = patch.groundingEndpoint !== undefined
        ? normalizeOptionalHttpUrl(patch.groundingEndpoint)
        : this.cached.groundingEndpoint
      const nextModel = patch.groundingModel !== undefined
        ? (patch.groundingModel.trim().length > 0 ? patch.groundingModel.trim() : undefined)
        : this.cached.groundingModel
      const nextCoDrive = typeof patch.coDriveEnabled === 'boolean'
        ? patch.coDriveEnabled
        : this.cached.coDriveEnabled
      const nextSpotlight = typeof patch.spotlightEnabled === 'boolean'
        ? patch.spotlightEnabled
        : this.cached.spotlightEnabled

      const doc: ObservationSettingsDocument = {
        format: OBSERVATION_SETTINGS_FORMAT,
        enableControl: typeof patch.enableControl === 'boolean' ? patch.enableControl : this.cached.enableControl,
        ambientEnabled: typeof patch.ambientEnabled === 'boolean' ? patch.ambientEnabled : this.cached.ambientEnabled,
        ...(nextEndpoint === undefined ? {} : { groundingEndpoint: nextEndpoint }),
        ...(nextModel === undefined ? {} : { groundingModel: nextModel }),
        ...(nextCoDrive === undefined ? {} : { coDriveEnabled: nextCoDrive }),
        ...(nextSpotlight === undefined ? {} : { spotlightEnabled: nextSpotlight }),
      }
      const payload = `${JSON.stringify(doc, null, 2)}\n`
      await writeSettingsFileAtomic(this.filePath(), payload)
      this.cached = doc
      this.loadedFromDisk = true
      return doc
    }
    const nextTask = this.writeQueue.then(runWrite, runWrite)
    this.writeQueue = nextTask.then(() => undefined, () => undefined)
    return nextTask
  }
}
