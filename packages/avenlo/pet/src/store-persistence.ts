/**
 * PetStore core-DB bootstrap, conflict-safe initial seeding, idempotent legacy `pet.json`
 * upgrade migration, and bounded transient refresh-failure recovery controller.
 * Strictly acyclic: never imports `store.ts` or `store-runtime-views.ts`.
 */
import { lstat, readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { ValidatedAppearance } from './appearance.ts'
import type { PetAssets } from './assets.ts'
import {
  initialCollection,
  LEGACY_PET_ID,
  parseCollection,
  parsePetId,
  type PetCollectionRead,
  type PetCollectionState,
} from './collection.ts'
import type { PetCoreDb } from './core-db-client.ts'
import { errnoCode, isRecord } from './shared.ts'
import { object, updateState, type PetState } from './state.ts'
import {
  assertPetCollectionBudget,
  assertPetViewBudget,
  buildCollectionSummary,
  projectPublicAppearance,
} from './store-text-helpers.ts'
import type { PetId, PetLimits, PetView } from './types.ts'

const MAX_LEGACY_PET_JSON_BYTES = 2 * 1024 * 1024
const BUILTIN_APPEARANCE_ID = 'dsh-pet-original'
const BUILTIN_APPEARANCE_VERSION = 'c253868-1'
const REFRESH_RETRY_DELAYS_MS = [50, 150, 400] as const
/** 瞬态刷新重试耗尽后的冷却时长，避免永久 fail-closed 锁死后续读操作。 */
export const REFRESH_FAILURE_COOLDOWN_MS = 10_000

/** Loaded initial or reconciled pet collection ready for {@link PetStore} construction. */
export interface LoadedPetCollection {
  readonly collection: PetCollectionState
  readonly appearances: Map<PetId, ValidatedAppearance | null>
  readonly payloadJson: string
}

/** Host callbacks provided by {@link PetStore} to {@link PetRefreshController}. */
export interface PetRefreshControllerHost {
  isActive(): boolean
  readPayload(): string | undefined
  persistedPayload(): string
  runRefresh(signal: AbortSignal, onReadPayload: (payload: string) => void): Promise<void>
  onFirstFailure(): void
}

/** 以已验证的常驻形象登记阶段 1，保留独立的成长开关与形象修订。 */
function initializeStandingStage(
  state: PetState,
  appearance: Pick<ValidatedAppearance, 'id' | 'version'>,
): PetState {
  const stage = { id: 'stage-1', label: '阶段 1', appearanceId: appearance.id, appearanceVersion: appearance.version }
  return { ...state, growth: { ...state.growth, stages: [stage], currentStageId: stage.id } }
}

/** Provision the built-in appearance and initial growth stage onto an untouched default pet state. */
function provisionBuiltin(state: PetState, appearance: ValidatedAppearance): PetState {
  return initializeStandingStage(updateState(state, {
    appearance: { id: appearance.id, version: appearance.version },
    enabled: true,
  }), appearance)
}

/** Validate collection and initial per-pet view byte budgets before persisting to SQLite. */
function assertLoadedCollectionBudget(
  collection: PetCollectionState,
  appearances: ReadonlyMap<PetId, ValidatedAppearance | null>,
  limits: PetLimits,
): void {
  assertPetCollectionBudget(buildCollectionSummary(collection), limits.maxSnapshotBytes)
  for (const [key, state] of Object.entries(collection.pets)) {
    const id = parsePetId(key)
    const appearance = appearances.get(id)
    if (appearance === undefined) throw new Error('pet: missing loaded appearance')
    const initialView: PetView = {
      revision: state.revision,
      enabled: state.enabled,
      boundSessionId: state.boundSessionId,
      profile: structuredClone(state.profile),
      appearance: appearance && state.appearance
        ? projectPublicAppearance(appearance, state.appearance.revision, true)
        : null,
      growth: structuredClone(state.growth),
      placement: { ...state.placement },
      renderer: { generation: 1, ready: false },
      command: null,
      work: { state: 'idle', task: null },
      pendingAppearance: null,
    }
    assertPetViewBudget(initialView, limits.maxSnapshotBytes)
  }
}

/** Load and deduplicate all validated appearances referenced by `collection`. */
async function loadCollectionAppearances(
  collection: PetCollectionState,
  assets: PetAssets,
): Promise<Map<PetId, ValidatedAppearance | null>> {
  const loaded = new Map<string, ValidatedAppearance>()
  const result = new Map<PetId, ValidatedAppearance | null>()
  for (const [key, state] of Object.entries(collection.pets)) {
    const id = parsePetId(key), selected = state.appearance
    if (selected === null) { result.set(id, null); continue }
    const cacheKey = JSON.stringify([selected.id, selected.version])
    let appearance = loaded.get(cacheKey)
    if (appearance === undefined) {
      appearance = await assets.load(selected.id, selected.version)
      loaded.set(cacheKey, appearance)
    }
    result.set(id, appearance)
  }
  return result
}

/** Read raw `payload_json` from `pet_state` (`singleton = 1`), or `undefined` when uninitialized. */
export function readPetStatePayload(coreDb: PetCoreDb): string | undefined {
  return coreDb.withRead((_db, prepare) => {
    const row = prepare('SELECT payload_json FROM pet_state WHERE singleton = 1').get()
    return isRecord(row) && typeof row['payload_json'] === 'string' ? row['payload_json'] : undefined
  }, undefined)
}

/** Write validated collection JSON into `pet_state` (`singleton = 1`) inside a `BEGIN IMMEDIATE` tx. */
export function writePetStatePayload(
  coreDb: PetCoreDb,
  revision: number,
  payloadJson: string,
  expectedPrevious?: string,
): void {
  coreDb.withImmediateTx((_db, prepare) => {
    if (expectedPrevious !== undefined) {
      const current = prepare('SELECT payload_json FROM pet_state WHERE singleton = 1').get()
      const currentPayload = isRecord(current) && typeof current['payload_json'] === 'string' ? current['payload_json'] : undefined
      if (currentPayload !== expectedPrevious) {
        throw new RemoteError('pet/revision-conflict', 'pet: collection revision conflict', {})
      }
    }
    prepare(
      `INSERT INTO pet_state (singleton, revision, payload_json, updated_at)
       VALUES (1, ?, ?, ?)
       ON CONFLICT(singleton) DO UPDATE SET
         revision = excluded.revision,
         payload_json = excluded.payload_json,
         updated_at = excluded.updated_at`,
    ).run(revision, payloadJson, Date.now())
  })
}

/** Insert an initial `pet_state` row only when no concurrent writer has initialized it yet. */
function tryInsertInitialPetState(coreDb: PetCoreDb, revision: number, payloadJson: string): boolean {
  return coreDb.withImmediateTx((_db, prepare) => {
    const existing = prepare('SELECT payload_json FROM pet_state WHERE singleton = 1').get()
    if (existing !== undefined) return false
    prepare(
      'INSERT INTO pet_state (singleton, revision, payload_json, updated_at) VALUES (1, ?, ?, ?)',
    ).run(revision, payloadJson, Date.now())
    return true
  })
}

/** Compare-and-swap an existing `pet_state` row, returning `false` when another writer updated it first. */
function tryCompareAndSwapPetState(
  coreDb: PetCoreDb,
  revision: number,
  payloadJson: string,
  expectedPrevious: string,
): boolean {
  return coreDb.withImmediateTx((_db, prepare) => {
    const current = prepare('SELECT payload_json FROM pet_state WHERE singleton = 1').get()
    const currentPayload = isRecord(current) && typeof current['payload_json'] === 'string' ? current['payload_json'] : undefined
    if (currentPayload !== expectedPrevious) return false
    prepare(
      `INSERT INTO pet_state (singleton, revision, payload_json, updated_at)
       VALUES (1, ?, ?, ?)
       ON CONFLICT(singleton) DO UPDATE SET
         revision = excluded.revision,
         payload_json = excluded.payload_json,
         updated_at = excluded.updated_at`,
    ).run(revision, payloadJson, Date.now())
    return true
  })
}

/** Re-read and adopt the winning `pet_state` row after a concurrent first-run seeding race. */
async function adoptWinningPetState(
  coreDb: PetCoreDb,
  limits: PetLimits,
  assets: PetAssets,
): Promise<LoadedPetCollection> {
  const winningRaw = readPetStatePayload(coreDb)
  if (winningRaw === undefined) throw new Error('pet: pet_state row missing')
  const winning = parseCollection(JSON.parse(winningRaw), limits)
  const appearances = await loadCollectionAppearances(winning.state, assets)
  assertLoadedCollectionBudget(winning.state, appearances, limits)
  return { collection: winning.state, appearances, payloadJson: winningRaw }
}

/** Deduplicate candidate legacy `pet.json` locations derived from `assetsDir` and `coreDb.dbPath`. */
function legacyPetJsonCandidates(coreDbPath: string, assetsDir?: string): readonly string[] {
  const rawCandidates = [
    ...(assetsDir === undefined ? [] : [join(dirname(assetsDir), 'pet.json')]),
    join(dirname(coreDbPath), 'pet', 'pet.json'),
    join(dirname(coreDbPath), 'pet.json'),
  ]
  const seen = new Set<string>()
  const unique: string[] = []
  for (const candidate of rawCandidates) {
    const resolvedPath = resolve(candidate)
    const key = process.platform === 'win32' ? resolvedPath.toLowerCase() : resolvedPath
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(resolvedPath)
  }
  return unique
}

/** Load appearances for a migrated legacy `pet.json`, preserving user settings if a custom asset is missing. */
async function loadLegacyAppearances(
  migrated: PetCollectionRead,
  assets: PetAssets,
  signal: AbortSignal,
): Promise<{
  readonly appearances: Map<PetId, ValidatedAppearance | null>
  readonly rawPets: Record<string, unknown>
}> {
  const loaded = new Map<string, ValidatedAppearance>()
  const appearances = new Map<PetId, ValidatedAppearance | null>()
  const rawPets: Record<string, unknown> = { ...migrated.rawPets }
  for (const [key, state] of Object.entries(migrated.state.pets)) {
    const id = parsePetId(key), selected = state.appearance
    if (selected === null) { appearances.set(id, null); continue }
    const cacheKey = JSON.stringify([selected.id, selected.version])
    let appearance = loaded.get(cacheKey)
    if (appearance === undefined) {
      try {
        appearance = await assets.load(selected.id, selected.version)
      } catch (loadError: unknown) {
        signal.throwIfAborted()
        if (selected.id === BUILTIN_APPEARANCE_ID && selected.version === BUILTIN_APPEARANCE_VERSION) {
          try {
            appearance = await assets.installBuiltin(signal)
          } catch (installError: unknown) {
            signal.throwIfAborted()
            console.warn(
              '[avenlo-pet] legacy pet.json builtin appearance could not be restored; clearing appearance while preserving settings:',
              installError instanceof Error ? installError.message : String(installError),
            )
          }
        } else {
          console.warn(
            `[avenlo-pet] legacy pet.json appearance ${selected.id}@${selected.version} unavailable; clearing appearance while preserving settings:`,
            loadError instanceof Error ? loadError.message : String(loadError),
          )
        }
      }
      if (appearance !== undefined) loaded.set(cacheKey, appearance)
    }
    if (appearance === undefined) {
      state.appearance = null
      rawPets[key] = { ...object(rawPets[key]), appearance: null }
      appearances.set(id, null)
    } else {
      appearances.set(id, appearance)
    }
  }
  return { appearances, rawPets }
}

/** Attempt one-shot legacy `pet.json` -> format-2 migration when `pet_state` is absent. */
async function tryLoadLegacyPetJson(
  coreDbPath: string,
  assetsDir: string | undefined,
  autoProvisionBuiltin: boolean,
  limits: PetLimits,
  assets: PetAssets,
  signal: AbortSignal,
): Promise<LoadedPetCollection | undefined> {
  for (const candidatePath of legacyPetJsonCandidates(coreDbPath, assetsDir)) {
    let info
    try {
      info = await lstat(candidatePath)
    } catch (error: unknown) {
      const code = errnoCode(error)
      if (code === 'ENOENT' || code === 'ENOTDIR') continue
      console.warn(
        `[avenlo-pet] unable to inspect legacy pet.json (${candidatePath}); falling back to initial state:`,
        error instanceof Error ? error.message : String(error),
      )
      return undefined
    }
    if (info.isDirectory()) continue
    if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_LEGACY_PET_JSON_BYTES) {
      console.warn(`[avenlo-pet] ignoring unsafe or oversized legacy pet.json (${candidatePath}); falling back to initial state`)
      return undefined
    }
    try {
      const rawBytes = await readFile(candidatePath)
      signal.throwIfAborted()
      const decoded: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rawBytes))
      const root = object(decoded)
      const parsed = root.format === 1
        ? parseCollection({ format: 2, revision: 0, pets: { [LEGACY_PET_ID]: root } }, limits)
        : parseCollection(decoded, limits)
      const petKeys = Object.keys(parsed.state.pets)
      const seedPet = parsed.state.pets[LEGACY_PET_ID]
      const untouchedDefault = autoProvisionBuiltin
        && parsed.state.revision === 0
        && petKeys.length === 1
        && petKeys[0] === LEGACY_PET_ID
        && seedPet?.revision === 0
        && seedPet.growth.stages.length === 0
      if (untouchedDefault && seedPet.appearance === null && !seedPet.enabled) {
        const builtin = await assets.installBuiltin(signal)
        parsed.state.pets[LEGACY_PET_ID] = provisionBuiltin(seedPet, builtin)
        const appearances = new Map<PetId, ValidatedAppearance | null>([[LEGACY_PET_ID, builtin]])
        assertLoadedCollectionBudget(parsed.state, appearances, limits)
        return { collection: parsed.state, appearances, payloadJson: JSON.stringify(parsed.state) }
      }
      const { appearances, rawPets } = await loadLegacyAppearances(parsed, assets, signal)
      const installed = appearances.get(LEGACY_PET_ID)
      if (untouchedDefault && installed?.id === BUILTIN_APPEARANCE_ID && installed.version === BUILTIN_APPEARANCE_VERSION) {
        const withStage = initializeStandingStage(seedPet, installed)
        parsed.state.pets[LEGACY_PET_ID] = withStage
        rawPets[LEGACY_PET_ID] = { ...object(rawPets[LEGACY_PET_ID]), growth: withStage.growth }
      }
      const normalized = parseCollection({ ...parsed.state, pets: rawPets }, limits)
      assertLoadedCollectionBudget(normalized.state, appearances, limits)
      return { collection: normalized.state, appearances, payloadJson: JSON.stringify(normalized.state) }
    } catch (error: unknown) {
      if (signal.aborted) throw error
      console.warn(
        `[avenlo-pet] failed to migrate legacy pet.json (${candidatePath}); falling back to initial state:`,
        error instanceof Error ? error.message : String(error),
      )
      return undefined
    }
  }
  return undefined
}

/**
 * Load, idempotently migrate legacy `pet.json` (only when `pet_state` is absent), or auto-provision
 * the durable pet collection inside `avenlo-core.sqlite` (`pet_state`), adopting any concurrent
 * winner cleanly instead of crashing startup on revision conflicts.
 */
export async function loadOrInitializeCollectionInCoreDb(
  coreDb: PetCoreDb,
  autoProvisionBuiltin: boolean,
  limits: PetLimits,
  assets: PetAssets,
  signal: AbortSignal,
  assetsDir?: string,
): Promise<LoadedPetCollection> {
  const raw = readPetStatePayload(coreDb)
  if (raw === undefined) {
    let candidate = await tryLoadLegacyPetJson(coreDb.dbPath, assetsDir, autoProvisionBuiltin, limits, assets, signal)
    if (candidate === undefined) {
      const initial = initialCollection()
      let defaultAppearance: ValidatedAppearance | null = null
      if (autoProvisionBuiltin) {
        defaultAppearance = await assets.installBuiltin(signal)
        const seedPet = initial.state.pets[LEGACY_PET_ID]
        if (seedPet !== undefined) {
          initial.state.pets[LEGACY_PET_ID] = provisionBuiltin(seedPet, defaultAppearance)
        }
      }
      const appearances = new Map<PetId, ValidatedAppearance | null>([[LEGACY_PET_ID, defaultAppearance]])
      assertLoadedCollectionBudget(initial.state, appearances, limits)
      candidate = { collection: initial.state, appearances, payloadJson: JSON.stringify(initial.state) }
    }
    if (tryInsertInitialPetState(coreDb, candidate.collection.revision, candidate.payloadJson)) {
      return candidate
    }
    return adoptWinningPetState(coreDb, limits, assets)
  }

  const decoded: unknown = JSON.parse(raw)
  const collection = parseCollection(decoded, limits)
  const petKeys = Object.keys(collection.state.pets)
  const seedPet = collection.state.pets[LEGACY_PET_ID]
  const untouchedDefault = autoProvisionBuiltin
    && collection.state.revision === 0
    && petKeys.length === 1
    && petKeys[0] === LEGACY_PET_ID
    && seedPet?.revision === 0
    && seedPet.growth.stages.length === 0
  if (untouchedDefault && seedPet.appearance === null && !seedPet.enabled) {
    const builtin = await assets.installBuiltin(signal)
    collection.state.pets[LEGACY_PET_ID] = provisionBuiltin(seedPet, builtin)
    const appearances = new Map<PetId, ValidatedAppearance | null>([[LEGACY_PET_ID, builtin]])
    assertLoadedCollectionBudget(collection.state, appearances, limits)
    const provisionedPayload = JSON.stringify(collection.state)
    if (tryCompareAndSwapPetState(coreDb, collection.state.revision, provisionedPayload, raw)) {
      return { collection: collection.state, appearances, payloadJson: provisionedPayload }
    }
    return adoptWinningPetState(coreDb, limits, assets)
  }

  const appearances = await loadCollectionAppearances(collection.state, assets)
  const installed = appearances.get(LEGACY_PET_ID)
  const addStage = untouchedDefault && installed?.id === BUILTIN_APPEARANCE_ID && installed.version === BUILTIN_APPEARANCE_VERSION
  const rawPets = { ...collection.rawPets }
  if (addStage) {
    const withStage = initializeStandingStage(seedPet, installed)
    collection.state.pets[LEGACY_PET_ID] = withStage
    rawPets[LEGACY_PET_ID] = { ...object(rawPets[LEGACY_PET_ID]), growth: withStage.growth }
  }
  const payloadJson = addStage ? JSON.stringify({ ...collection.state, pets: rawPets }) : raw
  assertLoadedCollectionBudget(collection.state, appearances, limits)
  if (addStage && !tryCompareAndSwapPetState(coreDb, collection.state.revision, payloadJson, raw)) {
    return adoptWinningPetState(coreDb, limits, assets)
  }
  return { collection: collection.state, appearances, payloadJson }
}

/**
 * Coordinates external `pet_state` refresh scheduling, bounded transient retry recovery,
 * inline self-healing when SQLite becomes readable again, and fail-closed corruption handling.
 */
export class PetRefreshController {
  private readonly abortController = new AbortController()
  private task: Promise<void> | undefined
  private pendingAgain = false
  private failure: Error | undefined
  private failedPayload: string | undefined
  private failureCooldownUntil = 0
  private deterministicFailure = false
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  private retryAttempts = 0

  constructor(private readonly host: PetRefreshControllerHost) {}

  get signal(): AbortSignal { return this.abortController.signal }

  hasFailure(): boolean { return this.failure !== undefined }

  clearFailure(): void {
    this.failure = undefined
    this.failedPayload = undefined
    this.failureCooldownUntil = 0
    this.deterministicFailure = false
    this.retryAttempts = 0
    this.cancelRetryTimer()
  }

  abort(reason: Error): void {
    this.cancelRetryTimer()
    this.abortController.abort(reason)
  }

  requestRefresh(fromRetry = false): void {
    if (!this.host.isActive()) return
    if (!fromRetry) {
      this.cancelRetryTimer()
      this.retryAttempts = 0
    }
    if (this.task !== undefined) { this.pendingAgain = true; return }
    let attemptedPayload: string | undefined
    const currentTask = this.host.runRefresh(this.abortController.signal, (payload) => { attemptedPayload = payload })
    this.task = currentTask
    void currentTask.catch((error: unknown) => {
      if (this.host.isActive()) this.markFailure(error, attemptedPayload)
    }).finally(() => {
      if (this.task === currentTask) this.task = undefined
      if (this.pendingAgain && this.host.isActive()) {
        this.pendingAgain = false
        this.requestRefresh(true)
      }
    })
  }

  readCurrentPayload(): string {
    if (this.failure !== undefined) {
      const cooldownElapsed = !this.deterministicFailure
        && this.failureCooldownUntil > 0
        && Date.now() >= this.failureCooldownUntil
      let livePayload: string | undefined
      try {
        livePayload = this.host.readPayload()
      } catch (_error) {
        if (cooldownElapsed && this.task === undefined && this.retryTimer === undefined) {
          this.failureCooldownUntil = 0
          this.requestRefresh()
        } else if (this.task === undefined && this.retryTimer === undefined) {
          this.scheduleRetry()
        }
        throw this.failure
      }
      if (livePayload === this.host.persistedPayload()) {
        this.clearFailure()
        return livePayload
      }
      if (livePayload !== undefined && (livePayload !== this.failedPayload || cooldownElapsed)) {
        if (this.task === undefined) {
          this.failureCooldownUntil = 0
          this.requestRefresh()
        }
      } else if (livePayload === undefined && this.task === undefined && this.retryTimer === undefined) {
        if (cooldownElapsed) {
          this.failureCooldownUntil = 0
          this.requestRefresh()
        } else {
          this.scheduleRetry()
        }
      }
      throw this.failure
    }
    try {
      const payload = this.host.readPayload()
      if (payload === undefined) throw new Error('pet: pet_state row missing')
      return payload
    } catch (error) {
      if (this.task === undefined) this.requestRefresh()
      throw new Error('pet: external state unavailable; refresh required', { cause: error })
    }
  }

  private isDeterministicPayloadError(error: unknown, attemptedPayload: string | undefined): boolean {
    if (attemptedPayload === undefined) return false
    if (error instanceof SyntaxError) return true
    return error instanceof Error && error.message.startsWith('pet: ')
  }

  private markFailure(error: unknown, attemptedPayload: string | undefined): void {
    const firstFailure = this.failure === undefined
    this.failure = new Error('pet: external synchronization failed', { cause: error })
    this.failedPayload = attemptedPayload
    this.deterministicFailure = this.isDeterministicPayloadError(error, attemptedPayload)
    if (this.deterministicFailure) {
      this.failureCooldownUntil = 0
      this.cancelRetryTimer()
    } else {
      this.scheduleRetry()
    }
    if (firstFailure) this.host.onFirstFailure()
  }

  private scheduleRetry(): void {
    if (!this.host.isActive() || this.retryTimer !== undefined) return
    const delay = REFRESH_RETRY_DELAYS_MS[this.retryAttempts]
    if (delay === undefined) {
      this.failureCooldownUntil = Date.now() + REFRESH_FAILURE_COOLDOWN_MS
      return
    }
    this.retryAttempts += 1
    const timer = setTimeout(() => {
      if (this.retryTimer !== timer) return
      this.retryTimer = undefined
      if (this.host.isActive() && this.failure !== undefined) this.requestRefresh(true)
    }, delay)
    timer.unref()
    this.retryTimer = timer
  }

  private cancelRetryTimer(): void {
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer)
      this.retryTimer = undefined
    }
  }
}
