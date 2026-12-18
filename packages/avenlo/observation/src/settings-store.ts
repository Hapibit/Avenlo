/**
 * Atomic file persistence (`0o600` temp + rename) for global computer observation and Tier-2 control settings.
 * Stores `{ format: 1, enableControl, ambientEnabled }` at `$DSH_HOME/avenlo/observation/settings.json`
 * (falling back to `~/.dsh/avenlo/observation/settings.json`).
 * @module @deepseek-ai/dsh-avenlo-observation/src/settings-store
 */

import { readFile } from 'node:fs/promises'
import { pickDefined, resolveObservationDataSubpath, writeSecureFileAtomic } from './internal-utils.ts'
import { isMouseSpeedProfile, type MouseSpeedProfile, type ResolvedFastControlSettings } from './types-fast-control.ts'
import { isPlainObject } from './ui-tree-utils.ts'

/** Schema version tag persisted in `settings.json`. */
export const OBSERVATION_SETTINGS_FORMAT = 1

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
  /** Optional mouse speed profile for Windows foreground fast control (`'instant' | 'fast' | 'natural'`). */
  readonly mouseSpeed?: MouseSpeedProfile
  /** Optional default dry-run mode suppressing physical Win32 `SendInput` dispatch. */
  readonly dryRunDefault?: boolean
  /** Optional corner-slam fail-safe toggle aborting macros when cursor hits screen corners. */
  readonly cornerFailSafe?: boolean
}

/** Public alias for persisted observation settings document {@link ObservationSettingsDocument}. */
export type ObservationSettings = ObservationSettingsDocument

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
  /** Default Windows fast mouse speed profile. */
  readonly mouseSpeed?: MouseSpeedProfile
  /** Default dry-run preference. */
  readonly dryRunDefault?: boolean
  /** Default corner fail-safe toggle. */
  readonly cornerFailSafe?: boolean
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

/**
 * Resolve optional fast-control & fail-safe settings on {@link ObservationSettingsDocument} with safe defaults
 * (`mouseSpeed: 'instant'`, `dryRunDefault: false`, `cornerFailSafe: true`).
 * @param doc - Persisted or fallback settings document (or partial fast-control fields).
 * @returns Fully populated {@link ResolvedFastControlSettings}.
 */
export function resolveFastControlSettings(
  doc?: Pick<ObservationSettingsDocument, 'mouseSpeed' | 'dryRunDefault' | 'cornerFailSafe'>,
): ResolvedFastControlSettings {
  return {
    mouseSpeed: doc?.mouseSpeed ?? 'instant',
    dryRunDefault: doc?.dryRunDefault ?? false,
    cornerFailSafe: doc?.cornerFailSafe ?? true,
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

/**
 * Resolve the absolute path to `$DSH_HOME/avenlo/observation/settings.json` following `home-paths` precedence:
 * explicit `filePath`, explicit `dshHome`, non-blank `$DSH_HOME`, then `~/.dsh`.
 * @param options - Optional home directory, environment map, or file path override.
 * @returns Normalized absolute path to `settings.json`.
 */
export function resolveObservationSettingsPath(options: ObservationSettingsStoreOptions = {}): string {
  return resolveObservationDataSubpath(options.filePath, 'settings.json', options)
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
  if (parsed.mouseSpeed !== undefined && !isMouseSpeedProfile(parsed.mouseSpeed)) {
    return null
  }
  if (parsed.dryRunDefault !== undefined && typeof parsed.dryRunDefault !== 'boolean') {
    return null
  }
  if (parsed.cornerFailSafe !== undefined && typeof parsed.cornerFailSafe !== 'boolean') {
    return null
  }

  return {
    format: OBSERVATION_SETTINGS_FORMAT,
    enableControl: parsed.enableControl,
    ambientEnabled: parsed.ambientEnabled,
    ...pickDefined({
      groundingEndpoint,
      groundingModel,
      coDriveEnabled: typeof parsed.coDriveEnabled === 'boolean' ? parsed.coDriveEnabled : undefined,
      spotlightEnabled: typeof parsed.spotlightEnabled === 'boolean' ? parsed.spotlightEnabled : undefined,
      mouseSpeed: isMouseSpeedProfile(parsed.mouseSpeed) ? parsed.mouseSpeed : undefined,
      dryRunDefault: typeof parsed.dryRunDefault === 'boolean' ? parsed.dryRunDefault : undefined,
      cornerFailSafe: typeof parsed.cornerFailSafe === 'boolean' ? parsed.cornerFailSafe : undefined,
    }),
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
   * Synchronously seed in-memory defaults when `settings.json` is absent on disk so lazy boot avoids
   * unnecessary `readFile` I/O while subsequent partial `update()` calls still preserve boot config.
   * @param defaults - Boot-time fallback flags (`enableControl`, `ambientEnabled`).
   * @returns Seeded in-memory {@link ObservationSettingsDocument}.
   */
  seedDefaults(defaults: {
    readonly enableControl?: boolean
    readonly ambientEnabled?: boolean
  } = {}): ObservationSettingsDocument {
    this.loadedFromDisk = false
    this.cached = {
      format: OBSERVATION_SETTINGS_FORMAT,
      enableControl: defaults.enableControl === true,
      ambientEnabled: defaults.ambientEnabled === true,
    }
    return this.cached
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
      ...(isMouseSpeedProfile(defaults.mouseSpeed) ? { mouseSpeed: defaults.mouseSpeed } : {}),
      ...(typeof defaults.dryRunDefault === 'boolean' ? { dryRunDefault: defaults.dryRunDefault } : {}),
      ...(typeof defaults.cornerFailSafe === 'boolean' ? { cornerFailSafe: defaults.cornerFailSafe } : {}),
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
      if (patch.mouseSpeed !== undefined && !isMouseSpeedProfile(patch.mouseSpeed)) {
        throw new Error('mouseSpeed must be one of instant, fast, natural')
      }
      const nextMouseSpeed = patch.mouseSpeed !== undefined ? patch.mouseSpeed : this.cached.mouseSpeed
      const nextDryRunDefault = typeof patch.dryRunDefault === 'boolean'
        ? patch.dryRunDefault
        : this.cached.dryRunDefault
      const nextCornerFailSafe = typeof patch.cornerFailSafe === 'boolean'
        ? patch.cornerFailSafe
        : this.cached.cornerFailSafe

      const doc: ObservationSettingsDocument = {
        format: OBSERVATION_SETTINGS_FORMAT,
        enableControl: typeof patch.enableControl === 'boolean' ? patch.enableControl : this.cached.enableControl,
        ambientEnabled: typeof patch.ambientEnabled === 'boolean' ? patch.ambientEnabled : this.cached.ambientEnabled,
        ...pickDefined({
          groundingEndpoint: nextEndpoint,
          groundingModel: nextModel,
          coDriveEnabled: nextCoDrive,
          spotlightEnabled: nextSpotlight,
          mouseSpeed: nextMouseSpeed,
          dryRunDefault: nextDryRunDefault,
          cornerFailSafe: nextCornerFailSafe,
        }),
      }
      const payload = `${JSON.stringify(doc, null, 2)}\n`
      await writeSecureFileAtomic(this.filePath(), payload)
      this.cached = doc
      this.loadedFromDisk = true
      return doc
    }
    const nextTask = this.writeQueue.then(runWrite, runWrite)
    this.writeQueue = nextTask.then(() => undefined, () => undefined)
    return nextTask
  }
}
