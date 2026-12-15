/**
 * Pet runtime state structures, collection/runtime view projection, byte-budget checks,
 * external disk-reconcile helpers, startup greeting builder, and work-state arbitration
 * extracted from {@link PetStore}. Strictly acyclic: never imports `store.ts`.
 */
import { randomUUID } from 'node:crypto'
import { watch, type FSWatcher } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Session } from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ValidatedAppearance } from './appearance.ts'
import type { PetAssets } from './assets.ts'
import {
  backupFormat1,
  initialCollection,
  LEGACY_PET_ID,
  parseCollection,
  parsePetId,
  type PetCollectionRead,
  type PetCollectionState,
} from './collection.ts'
import { PlaybackStore } from './playback.ts'
import {
  applyMoodLabel as sanitizeMoodLabel,
  buildStartupGreeting,
  desktopInteractionSettings,
  object,
  parseState,
  pruneSurfacedDigestIds,
  startupGreetingSettings,
  text,
  updateState,
  type PetState,
} from './state.ts'
import {
  assertPetCollectionBudget,
  assertPetViewBudget,
  assertPetWriteBudget,
  buildCollectionSummary,
  buildPetCatalog,
  fitPetWorkBudget,
  hasAsciiControl,
  projectPublicAppearance,
} from './store-text-helpers.ts'
import {
  PET_OWNER_SESSION,
  type PetSilentNoticeState,
  type WhisperRequest,
} from './store-whisper-chat.ts'
import type {
  PetCatalog,
  PetCollectionView,
  PetCommandId,
  PetDesktopInteractionConfig,
  PetId,
  PetLimits,
  PetView,
  PlaybackOutcome,
  PlaybackRecord,
  PlaybackReport,
} from './types.ts'
import {
  arbitrateWork,
  arbitrateWorkSessions,
  WORK_TERMINAL_KEEP_MS,
  type PetWorkEntry,
  type PetWorkState,
} from './work.ts'

/** Pending appearance candidate awaiting renderer decode confirmation. */
export interface Pending {
  requestId: string
  expected: number
  next: PetState & { appearance: NonNullable<PetState['appearance']> }
  appearance: ValidatedAppearance
  origin: 'growth' | 'appearance'
  phase: 'prepared' | 'committing'
  revoked: boolean
  releaseAsset(): void
}

/** Mutable in-memory runtime record paired with one durable pet entry. */
export interface PetRuntime {
  state: PetState
  appearance: ValidatedAppearance | null
  pending: Pending | undefined
  command: PlaybackRecord | null
  generation: number
  ready: boolean
  moodLabel?: string | undefined
  userSleeping?: boolean | undefined
  lastInteractionAt?: number | undefined
  lastInteractionKind?: string | undefined
  userInteraction?: { generation: number; sleepOrdinal: number; gestureOrdinal: number; feedingPlayback?: string }
  writing: boolean
  whisper: WhisperRequest | undefined
  notice?: PetSilentNoticeState | undefined
  lastWhisperBySession: WeakMap<Session, string>
  playback: PlaybackStore
  observers: Set<() => void>
}

/** Prepared per-pet state update staged during external disk reconciliation. */
export interface PreparedReconcileItem {
  readonly id: PetId
  readonly runtime: PetRuntime
  readonly state: PetState
  readonly appearance: ValidatedAppearance | null
  readonly added: boolean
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

/**
 * Replace `runtime.pending` while releasing any previously held candidate asset lease.
 * @param runtime - Target live pet runtime.
 * @param next - New pending appearance candidate, or `undefined` to clear.
 */
export function replacePending(runtime: PetRuntime, next?: Pending): void {
  const previous = runtime.pending
  runtime.pending = next
  previous?.releaseAsset()
}

/**
 * Construct a fresh in-memory {@link PetRuntime} for a validated durable pet state.
 * @param state - Validated persisted pet state.
 * @param appearance - Loaded validated appearance, or `null` when unassigned.
 * @param limits - Resolved bounded runtime limits.
 * @returns Initialized runtime record ready for tracking.
 */
export function createPetRuntime(
  state: PetState,
  appearance: ValidatedAppearance | null,
  limits: PetLimits,
): PetRuntime {
  return {
    state,
    appearance,
    pending: undefined,
    command: null,
    generation: 1,
    ready: false,
    writing: false,
    whisper: undefined,
    lastWhisperBySession: new WeakMap(),
    playback: new PlaybackStore({
      now: Date.now,
      keepMs: limits.playbackKeepMs,
      maxRecords: limits.maxPlaybackRecords,
    }),
    observers: new Set(),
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

/**
 * Load, migrate (format-1 -> format-2), or auto-provision the durable pet collection on disk
 * while holding the state file lock.
 * @param path - Absolute path to the persisted collection JSON file.
 * @param autoProvisionBuiltin - Whether to install and select the built-in appearance on fresh setups.
 * @param limits - Resolved bounded collection and snapshot limits.
 * @param assets - Appearance asset store used to load or install assets.
 * @param signal - Cancellation signal for disk and asset I/O.
 * @returns Loaded collection state, appearance map, serialized bytes, and disk commit callback.
 */
export async function loadOrInitializeCollectionOnDisk(
  path: string,
  autoProvisionBuiltin: boolean,
  limits: PetLimits,
  assets: PetAssets,
  signal: AbortSignal,
): Promise<{
  readonly collection: PetCollectionState
  readonly appearances: Map<PetId, ValidatedAppearance | null>
  readonly bytes: Buffer
  readonly commitDisk: () => Promise<void>
}> {
  let raw: Buffer
  try {
    raw = await readFile(path)
  } catch (error) {
    if (!(typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT')) throw error
    const initial = initialCollection()
    let defaultAppearance: ValidatedAppearance | null = null
    if (autoProvisionBuiltin) {
      defaultAppearance = await assets.installBuiltin(signal)
      const seedPet = initial.state.pets[LEGACY_PET_ID]
      if (seedPet !== undefined) {
        initial.state.pets[LEGACY_PET_ID] = provisionBuiltin(seedPet, defaultAppearance)
      }
    }
    const bytes = Buffer.from(JSON.stringify(initial.state) + '\n')
    return {
      collection: initial.state,
      appearances: new Map([[LEGACY_PET_ID, defaultAppearance]]),
      bytes,
      commitDisk: async () => {
        await writeFileAtomic(path, bytes, { mode: 0o600, dirMode: 0o700 })
      },
    }
  }
  const decoded: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))
  const input = object(decoded)
  const migrated = input.format === 1
  const collection = migrated
    ? parseCollection({ format: 2, revision: 0, pets: { [LEGACY_PET_ID]: input } }, limits)
    : parseCollection(decoded, limits)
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
    const provisionedBytes = Buffer.from(JSON.stringify(collection.state) + '\n')
    return {
      collection: collection.state,
      appearances: new Map([[LEGACY_PET_ID, builtin]]),
      bytes: provisionedBytes,
      commitDisk: async () => {
        if (migrated) await backupFormat1(path, raw)
        await writeFileAtomic(path, provisionedBytes, { mode: 0o600, dirMode: 0o700 })
      },
    }
  }
  const appearances = await loadCollectionAppearances(collection.state, assets)
  const installed = appearances.get(LEGACY_PET_ID)
  const addStage = untouchedDefault && installed?.id === 'dsh-pet-original' && installed.version === 'c253868-1'
  const rawPets = { ...collection.rawPets }
  if (addStage) {
    const withStage = initializeStandingStage(seedPet, installed)
    collection.state.pets[LEGACY_PET_ID] = withStage
    rawPets[LEGACY_PET_ID] = { ...object(rawPets[LEGACY_PET_ID]), growth: withStage.growth }
  }
  const changed = migrated || addStage
  const bytes = changed ? Buffer.from(JSON.stringify({ ...collection.state, pets: rawPets }) + '\n') : raw
  return {
    collection: collection.state,
    appearances,
    bytes,
    commitDisk: async () => {
      if (migrated) await backupFormat1(path, raw)
      if (changed) await writeFileAtomic(path, bytes, { mode: 0o600, dirMode: 0o700 })
    },
  }
}

/** Project the raw, unbudgeted {@link PetView} for one live pet runtime. */
function projectRawRuntimeView(
  runtime: PetRuntime,
  work: ReadonlyMap<string, PetWorkEntry>,
  now = Date.now(),
): PetView {
  const { state, appearance, pending } = runtime
  const workSessions = state.profile.workEnabled ? arbitrateWorkSessions(work, now) : []
  return {
    revision: state.revision,
    enabled: state.enabled,
    boundSessionId: state.boundSessionId,
    profile: structuredClone(state.profile),
    appearance: appearance && state.appearance
      ? projectPublicAppearance(appearance, state.appearance.revision, pending === undefined)
      : null,
    growth: structuredClone(state.growth),
    placement: { ...state.placement },
    renderer: { generation: runtime.generation, ready: runtime.ready },
    command: runtime.command ? runtime.playback.get(runtime.command) ?? null : null,
    work: state.profile.workEnabled ? arbitrateWork(work, now) : { state: 'idle', task: null },
    ...(workSessions.length > 0 ? { workSessions } : {}),
    pendingAppearance: pending && !pending.revoked ? {
      requestId: pending.requestId,
      ...projectPublicAppearance(pending.appearance, pending.next.appearance.revision),
    } : null,
  }
}

/**
 * Project one live pet runtime view fitted within `maxSnapshotBytes`.
 * @param runtime - Target live pet runtime.
 * @param work - Active session work entries keyed by session ID.
 * @param maxSnapshotBytes - Configured maximum domain snapshot byte limit.
 * @param now - Evaluation timestamp in epoch milliseconds.
 * @returns Budget-fitted {@link PetView}.
 */
export function projectRuntimeView(
  runtime: PetRuntime,
  work: ReadonlyMap<string, PetWorkEntry>,
  maxSnapshotBytes: number,
  now = Date.now(),
): PetView {
  return fitPetWorkBudget(projectRawRuntimeView(runtime, work, now), maxSnapshotBytes)
}

/**
 * Project a prospective post-write view for budget verification before atomic commit.
 * @param runtime - Target live pet runtime.
 * @param next - Prospective updated pet state.
 * @param appearance - Prospective validated appearance, or `null`.
 * @param work - Active session work entries keyed by session ID.
 * @param maxSnapshotBytes - Configured maximum domain snapshot byte limit.
 * @param now - Evaluation timestamp in epoch milliseconds.
 * @returns Budget-fitted prospective {@link PetView}.
 */
export function projectCandidateView(
  runtime: PetRuntime,
  next: PetState,
  appearance: ValidatedAppearance | null,
  work: ReadonlyMap<string, PetWorkEntry>,
  maxSnapshotBytes: number,
  now = Date.now(),
): PetView {
  return fitPetWorkBudget({
    ...projectRawRuntimeView(runtime, work, now),
    revision: next.revision,
    enabled: next.enabled,
    boundSessionId: next.boundSessionId,
    profile: structuredClone(next.profile),
    placement: next.placement,
    growth: next.growth,
    appearance: appearance && next.appearance ? projectPublicAppearance(appearance, next.appearance.revision, true) : null,
    pendingAppearance: null,
  }, maxSnapshotBytes)
}

/**
 * Project an in-memory collection summary directly from live runtimes without touching disk.
 * @param collectionRevision - Current collection revision counter.
 * @param runtimes - Live pet runtimes keyed by pet ID.
 * @returns Collection summary view for domain publishing.
 */
export function projectCachedCollectionView(
  collectionRevision: number,
  runtimes: ReadonlyMap<PetId, PetRuntime>,
): PetCollectionView {
  return {
    revision: collectionRevision,
    pets: [...runtimes.entries()].map(([petId, { state: pet }]) => ({
      petId,
      revision: pet.revision,
      name: pet.profile.name,
      enabled: pet.enabled,
      appearance: pet.appearance === null ? null : { ...pet.appearance },
      placement: { ...pet.placement },
      growth: { enabled: pet.growth.enabled, currentStageId: pet.growth.currentStageId },
    })),
  }
}

/**
 * Read the primary pet's cached enabled flag and normalized desktop-interaction preferences.
 * @param runtimes - Live pet runtimes keyed by pet ID.
 * @returns Cached enabled state and interaction config, or `undefined` when no pets exist.
 */
export function projectCachedDesktopInteraction(
  runtimes: ReadonlyMap<PetId, PetRuntime>,
): { readonly enabled: boolean; readonly config: PetDesktopInteractionConfig } | undefined {
  const target = runtimes.get(LEGACY_PET_ID) ?? runtimes.values().next().value
  if (target === undefined) return undefined
  return {
    enabled: target.state.enabled,
    config: desktopInteractionSettings(target.state.profile),
  }
}

/**
 * Check whether any pet or growth stage in `collection` references `(id, version)`.
 * @param collection - Persisted pet collection state.
 * @param id - Target appearance ID.
 * @param version - Target appearance version.
 * @returns `true` if any pet or growth stage references the appearance version.
 */
export function collectionReferencesAppearance(
  collection: PetCollectionState,
  id: string,
  version: string,
): boolean {
  return Object.values(collection.pets).some(
    pet => (pet.appearance?.id === id && pet.appearance.version === version)
      || pet.growth.stages.some(stage => stage.appearanceId === id && stage.appearanceVersion === version),
  )
}

/**
 * Build a reset cloned {@link PetState} from a template pet with offset placement.
 * @param template - Source template pet state.
 * @param validName - Validated display name for the cloned pet.
 * @returns Reset cloned pet state ready for collection persistence.
 */
export function buildClonedPetState(template: PetState, validName: string): PetState {
  const clone = structuredClone(template)
  clone.revision = 0
  clone.profile.name = validName
  clone.processedGrowthEvents = []
  delete clone.surfacedDigestIds
  clone.enabled = clone.enabled && clone.appearance !== null
  const offset = (value: number): number => (value <= 0x7fffffff - 24 ? value + 24 : value - 24)
  clone.placement = { ...clone.placement, x: offset(clone.placement.x), y: offset(clone.placement.y) }
  return clone
}

/**
 * Project a prospective pending-appearance view fitted within `maxSnapshotBytes` consistently with runtime views.
 * @param params - Runtime, preview appearance, work entries, and snapshot budget options.
 * @returns Budget-fitted {@link PetView} carrying the prospective pending appearance.
 */
export function projectPendingCandidateView(params: {
  readonly runtime: PetRuntime
  readonly preview: ValidatedAppearance
  readonly appearanceRevision: number
  readonly work: ReadonlyMap<string, PetWorkEntry>
  readonly maxSnapshotBytes: number
  readonly requestId?: string
  readonly now?: number
}): PetView {
  const { runtime, preview, appearanceRevision, work, maxSnapshotBytes, requestId = '0'.repeat(36), now = Date.now() } = params
  const base = projectRawRuntimeView(runtime, work, now)
  const { state, appearance } = runtime
  return fitPetWorkBudget({
    ...base,
    appearance: appearance && state.appearance
      ? projectPublicAppearance(appearance, state.appearance.revision, false)
      : null,
    pendingAppearance: {
      requestId,
      ...projectPublicAppearance(preview, appearanceRevision),
    },
  }, maxSnapshotBytes)
}

/**
 * Pre-validate state, write budget, and pending-appearance snapshot budget before installing an appearance.
 * @param params - Current state, runtime, preview appearance, limits, and active work map.
 */
export function assertImportAppearanceCandidateBudget(params: {
  readonly current: PetState
  readonly runtime: PetRuntime
  readonly preview: ValidatedAppearance
  readonly limits: PetLimits
  readonly work: ReadonlyMap<string, PetWorkEntry>
}): void {
  const { current, runtime, preview, limits, work } = params
  const projected = updateState(current, { appearance: { id: preview.id, version: preview.version } })
  const changing = current.appearance === null
    || current.appearance.id !== preview.id
    || current.appearance.version !== preview.version
  if (!changing && projected.appearance && current.appearance) {
    projected.appearance.revision = current.appearance.revision
  }
  projected.revision = current.revision + 1
  const validated = parseState(projected, limits)
  assertPetWriteBudget(
    projectCandidateView(runtime, validated, preview, work, limits.maxSnapshotBytes),
    validated.profile.workEnabled,
    limits.maxSnapshotBytes,
  )
  if (changing) {
    const selection = validated.appearance
    if (selection === null) throw new Error('pet: imported appearance selection required')
    assertPetViewBudget(
      projectPendingCandidateView({
        runtime,
        preview,
        appearanceRevision: selection.revision,
        work,
        maxSnapshotBytes: limits.maxSnapshotBytes,
      }),
      limits.maxSnapshotBytes,
    )
  }
}

/**
 * Consume a live renderer gesture once, or a completed owner-requested feeding playback
 * on `runtime`, updating interaction timestamps and sleep state.
 * @param runtime - Target live pet runtime.
 * @param generation - Renderer generation expected by the caller.
 * @param token - Monotonic sleep/gesture ordinal or completed feeding playback ID.
 * @returns `true` when the interaction token was accepted and applied.
 */
export function claimRuntimeUserInteraction(
  runtime: PetRuntime,
  generation: number,
  token: { sleepOrdinal: number } | { gestureOrdinal: number } | { feedingPlayback: string },
): boolean {
  if (!runtime.ready || !runtime.state.enabled || runtime.generation !== generation || runtime.pending !== undefined) {
    return false
  }
  const previous = runtime.userInteraction
  const marker: NonNullable<PetRuntime['userInteraction']> = previous?.generation === generation
    ? previous
    : { generation, sleepOrdinal: 0, gestureOrdinal: 0 }
  if ('sleepOrdinal' in token) {
    if (!Number.isSafeInteger(token.sleepOrdinal) || token.sleepOrdinal <= marker.sleepOrdinal) return false
    marker.sleepOrdinal = token.sleepOrdinal
  } else if ('gestureOrdinal' in token) {
    if (!Number.isSafeInteger(token.gestureOrdinal) || token.gestureOrdinal <= marker.gestureOrdinal) return false
    marker.gestureOrdinal = token.gestureOrdinal
  } else {
    const command = runtime.command === null ? undefined : runtime.playback.get(runtime.command)
    if (command?.status !== 'ended' || !command.rendererTerminalReported || command.sessionId !== PET_OWNER_SESSION
      || command.rendererGeneration !== generation || command.playbackId !== token.feedingPlayback
      || marker.feedingPlayback === token.feedingPlayback
      || !runtime.appearance?.actions.some(action => action.name === command.name && action.pool === 'baifan')) {
      return false
    }
    marker.feedingPlayback = token.feedingPlayback
  }
  runtime.userInteraction = marker
  runtime.lastInteractionAt = Date.now()
  if ('sleepOrdinal' in token) {
    // Actual sleep/wake direction is tracked by `recordPetInteraction`.
    runtime.lastInteractionKind = 'sleep-toggle'
  } else if ('gestureOrdinal' in token) {
    runtime.userSleeping = false
    runtime.lastInteractionKind = 'gesture'
  } else {
    runtime.userSleeping = false
    runtime.lastInteractionKind = 'feed'
  }
  return true
}

/**
 * Attach an optional one-shot startup greeting payload to a ready pet view.
 * @param params - Base view, pet identity, greeting state trackers, and greeting options.
 * @returns Updated {@link PetView} with startup greeting or explicit `null` when suppressed.
 */
export function applyStartupGreetingIfEligible(params: {
  readonly view: PetView
  readonly petId: PetId
  readonly runtime: PetRuntime
  readonly startupGreetedPets: Set<PetId>
  readonly greetingCursorByPet: Map<PetId, number>
  readonly greetingOptions?: { silent?: boolean; moodLabel?: string; now?: Date; random?: () => number }
}): PetView {
  const { view, petId, runtime, startupGreetedPets, greetingCursorByPet, greetingOptions } = params
  if (runtime.state.enabled && startupGreetingSettings(runtime.state.profile).enabled
    && greetingOptions?.silent !== true && !startupGreetedPets.has(petId)) {
    startupGreetedPets.add(petId)
    const now = greetingOptions?.now ?? new Date()
    const nextCursor = greetingCursorByPet.get(petId) ?? 0
    if (greetingOptions?.random === undefined) greetingCursorByPet.set(petId, nextCursor + 1)
    const effectiveMood = greetingOptions?.moodLabel ?? runtime.moodLabel
    const greetingText = buildStartupGreeting({
      name: runtime.state.profile.name,
      now,
      ...(runtime.state.profile.startupGreeting?.lines === undefined
        ? {}
        : { lines: runtime.state.profile.startupGreeting.lines }),
      ...(greetingOptions?.random === undefined ? { cursor: nextCursor } : { random: greetingOptions.random }),
      ...(effectiveMood === undefined ? {} : { moodLabel: effectiveMood }),
    })
    return {
      ...view,
      startupGreeting: {
        greetingId: randomUUID(),
        generation: runtime.generation,
        text: greetingText,
        expiresAt: now.getTime() + 10_000,
      },
    }
  }
  return greetingOptions === undefined ? view : { ...view, startupGreeting: null }
}

/**
 * Validate an externally updated pet collection, load any changed appearances, and
 * verify view/collection byte budgets before mutating live runtimes.
 * @param params - External collection read, current revision, runtimes, assets, limits, and guards.
 * @returns Staged per-pet updates ready for atomic commit into live runtimes.
 */
export async function prepareExternalReconcile(params: {
  readonly collection: PetCollectionRead
  readonly currentCollectionRevision: number
  readonly runtimes: ReadonlyMap<PetId, PetRuntime>
  readonly limits: PetLimits
  readonly assets: PetAssets
  readonly work: ReadonlyMap<string, PetWorkEntry>
  readonly signal: AbortSignal
  readonly assertLive: () => void
}): Promise<PreparedReconcileItem[]> {
  const { collection, currentCollectionRevision, runtimes, limits, assets, work, signal, assertLive } = params
  if (collection.state.revision < currentCollectionRevision) {
    throw new Error('pet: external collection revision rollback')
  }
  assertPetCollectionBudget(buildCollectionSummary(collection.state), limits.maxSnapshotBytes)
  const changed: PreparedReconcileItem[] = []
  const created: PetRuntime[] = []
  const loaded = new Map<string, ValidatedAppearance>()
  try {
    for (const [key, state] of Object.entries(collection.state.pets)) {
      const id = parsePetId(key), previous = runtimes.get(id)
      if (previous && JSON.stringify(previous.state) === JSON.stringify(state)) continue
      if (previous && state.revision <= previous.state.revision) {
        throw new Error('pet: external pet revision conflict')
      }
      const selected = state.appearance
      let appearance: ValidatedAppearance | null = null
      if (selected !== null) {
        if (previous?.appearance?.id === selected.id && previous.appearance.version === selected.version) {
          appearance = previous.appearance
        } else {
          const cacheKey = JSON.stringify([selected.id, selected.version])
          appearance = loaded.get(cacheKey) ?? await assets.load(selected.id, selected.version)
          loaded.set(cacheKey, appearance)
        }
      }
      const runtime = previous ?? createPetRuntime(state, appearance, limits)
      if (!previous) created.push(runtime)
      const projected = previous
        ? projectCandidateView(runtime, state, appearance, work, limits.maxSnapshotBytes)
        : projectRuntimeView(runtime, work, limits.maxSnapshotBytes)
      assertPetViewBudget(projected, limits.maxSnapshotBytes)
      changed.push({ id, runtime, state, appearance, added: previous === undefined })
    }
    signal.throwIfAborted()
    assertLive()
    return changed
  } catch (error) {
    for (const runtime of created) runtime.playback.dispose()
    throw error
  }
}

/**
 * Apply validated external reconcile removals and updates to live runtimes.
 * @param params - Committed collection, runtime map, staged changes, and whisper/invalidation callbacks.
 * @returns Lists of removed and updated {@link PetRuntime} entries.
 */
export function applyExternalReconcile(params: {
  readonly collection: PetCollectionState
  readonly runtimes: Map<PetId, PetRuntime>
  readonly changed: readonly PreparedReconcileItem[]
  readonly clearWhisper: (runtime: PetRuntime, removal: 'now' | 'deferred' | 'none') => void
  readonly invalidate: (runtime: PetRuntime) => void
}): { readonly removedRuntimes: PetRuntime[]; readonly updatedRuntimes: PetRuntime[] } {
  const { collection, runtimes, changed, clearWhisper, invalidate } = params
  const removed = [...runtimes.entries()].filter(([id]) => !Object.hasOwn(collection.pets, id))
  const removedRuntimes: PetRuntime[] = []
  for (const [id, runtime] of removed) {
    teardownRemovedRuntime(runtime, clearWhisper)
    runtimes.delete(id)
    removedRuntimes.push(runtime)
  }
  const updatedRuntimes: PetRuntime[] = []
  for (const item of changed) {
    const { id, runtime, state, appearance, added } = item
    if (added) { runtimes.set(id, runtime); continue }
    const previous = runtime.state
    // A coalesced external revision may have hidden and re-shown this pet between snapshots.
    if (runtime.whisper !== undefined && runtime.whisper.result === undefined) clearWhisper(runtime, 'deferred')
    const oldAppearance = previous.appearance, nextAppearance = state.appearance
    const invalidates = runtime.pending !== undefined || previous.enabled !== state.enabled
      || previous.boundSessionId !== state.boundSessionId
      || oldAppearance?.id !== nextAppearance?.id || oldAppearance?.version !== nextAppearance?.version
      || oldAppearance?.revision !== nextAppearance?.revision
    if (runtime.pending) runtime.pending.revoked = true
    replacePending(runtime)
    if (invalidates) invalidate(runtime)
    runtime.state = state
    runtime.appearance = appearance
    updatedRuntimes.push(runtime)
  }
  return { removedRuntimes, updatedRuntimes }
}

/** Host callbacks provided by {@link PetStore} to {@link PetWorkTracker}. */
export interface PetWorkTrackerHost {
  isActive(): boolean
  assertLive(): void
  onWorkChanged(): void
}

/**
 * Tracks per-session desktop pet work-state entries, todo-task precedence,
 * and automatic expiry timers for terminal states.
 */
export class PetWorkTracker {
  private readonly work = new Map<string, PetWorkEntry>()
  private readonly workHasTodoTask = new Set<string>()
  private workExpiryTimer: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly host: PetWorkTrackerHost) {}

  /**
   * Read-only view of active work-state entries for view arbitration.
   * @returns Read-only map of active session work entries keyed by session ID.
   */
  entries(): ReadonlyMap<string, PetWorkEntry> {
    return this.work
  }

  private syncExpiryTimer(): void {
    if (this.workExpiryTimer !== undefined) {
      clearTimeout(this.workExpiryTimer)
      this.workExpiryTimer = undefined
    }
    if (!this.host.isActive()) return
    let earliestExpiry: number | undefined
    for (const entry of this.work.values()) {
      if (entry.state !== 'success' && entry.state !== 'error') continue
      const expiresAt = entry.updatedAt + WORK_TERMINAL_KEEP_MS + 1
      if (earliestExpiry === undefined || expiresAt < earliestExpiry) earliestExpiry = expiresAt
    }
    if (earliestExpiry === undefined) return
    const delay = Math.min(2_147_483_647, Math.max(0, earliestExpiry - Date.now()))
    const timer = setTimeout(() => {
      if (this.workExpiryTimer !== timer) return
      this.workExpiryTimer = undefined
      if (!this.host.isActive()) return
      const now = Date.now()
      let expired = false
      for (const [sessionId, entry] of this.work) {
        if ((entry.state === 'success' || entry.state === 'error') && now - entry.updatedAt > WORK_TERMINAL_KEEP_MS) {
          this.work.delete(sessionId)
          this.workHasTodoTask.delete(sessionId)
          expired = true
        }
      }
      this.syncExpiryTimer()
      if (expired) this.host.onWorkChanged()
    }, delay)
    timer.unref()
    this.workExpiryTimer = timer
  }

  /**
   * Update or remove one root Session's work-state arbitration entry.
   * @param sessionId - Owning root Session ID.
   * @param state - Next work state, or `null` to clear the entry.
   * @param task - Optional activity task label.
   * @param title - Optional Session display title (clamped to 24 code points).
   */
  setWork(sessionId: string, state: PetWorkState | null, task?: string | null, title?: string | null): void {
    this.host.assertLive()
    if (state === null) {
      this.work.delete(sessionId)
      this.workHasTodoTask.delete(sessionId)
    } else {
      const prev = this.work.get(sessionId)
      const rawTitle = typeof title === 'string' && title.trim().length > 0 ? title.trim() : prev?.title
      const boundedTitle = rawTitle ? Array.from(rawTitle).slice(0, 24).join('') : undefined
      let nextTask: string | null
      if (state === 'thinking') {
        this.workHasTodoTask.delete(sessionId)
        nextTask = task ?? null
      } else if (this.workHasTodoTask.has(sessionId)) {
        nextTask = prev?.task ?? null
      } else {
        nextTask = task === undefined ? (prev?.task ?? null) : task
      }
      this.work.set(sessionId, {
        state,
        task: nextTask,
        ...(boundedTitle === undefined ? {} : { title: boundedTitle }),
        updatedAt: Date.now(),
      })
    }
    this.syncExpiryTimer()
    this.host.onWorkChanged()
  }

  /**
   * Attach or clear the current todo task label on an existing active work entry.
   * @param sessionId - Owning root Session ID.
   * @param task - Active to-do task label, or `null` to clear.
   */
  setWorkTask(sessionId: string, task: string | null): void {
    this.host.assertLive()
    const entry = this.work.get(sessionId)
    if (entry === undefined) return
    if (typeof task === 'string' && task.length > 0) this.workHasTodoTask.add(sessionId)
    else this.workHasTodoTask.delete(sessionId)
    entry.task = task
    entry.updatedAt = Date.now()
    this.syncExpiryTimer()
    this.host.onWorkChanged()
  }

  /**
   * Clear any cached work-state arbitration entry when a root Session is disposed.
   * @param sessionId - Disposed root Session ID.
   * @returns `true` if an existing entry was removed.
   */
  clearWork(sessionId: string): boolean {
    if (!this.host.isActive()) return false
    if (!this.work.delete(sessionId)) return false
    this.workHasTodoTask.delete(sessionId)
    this.syncExpiryTimer()
    this.host.onWorkChanged()
    return true
  }

  /** Cancel pending work-expiry timers and clear tracked sets on store disposal. */
  dispose(): void {
    if (this.workExpiryTimer !== undefined) {
      clearTimeout(this.workExpiryTimer)
      this.workExpiryTimer = undefined
    }
    this.workHasTodoTask.clear()
  }
}

const WATCHER_RETRY_MS = [100, 250, 500] as const
const WATCHER_POLL_MS = 5000
const STATE_READ_RETRY_MS = [25, 50, 100] as const
const TRANSIENT_READ_ERRORS = new Set(['EACCES', 'EAGAIN', 'EBUSY', 'EMFILE', 'ENFILE', 'ENOENT', 'EPERM'])

/**
 * Check whether a filesystem error code represents a transient retryable read error.
 * @param error - Caught error value from file I/O.
 * @returns `true` if the error code is a transient lock/open race code.
 */
export function isTransientReadError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' && TRANSIENT_READ_ERRORS.has(error.code)
}

/**
 * Read raw pet state bytes with short bounded backoff for transient Windows/POSIX lock races.
 * @param path - Absolute path to the persisted collection JSON file.
 * @param signal - Cancellation signal aborting pending retries.
 * @returns Raw file contents buffer.
 */
export async function readStateBytesWithRetry(path: string, signal: AbortSignal): Promise<Buffer> {
  let retries = 0
  while (true) {
    signal.throwIfAborted()
    try { return await readFile(path, { signal }) }
    catch (error) {
      const delay = STATE_READ_RETRY_MS[retries++]
      if (delay === undefined || !isTransientReadError(error)) throw error
      await wait(delay, undefined, { signal })
    }
  }
}

/** Manages the non-persistent directory `FSWatcher` with bounded retry/polling recovery. */
export class PetFileWatcher {
  private watcher: FSWatcher | undefined
  private watcherTimer: ReturnType<typeof setTimeout> | undefined
  private watcherRetries = 0

  constructor(
    private readonly path: string,
    private readonly isActive: () => boolean,
    private readonly onChange: () => void,
  ) {}

  /** Start watching the durable pet state file directory. */
  start(): void {
    if (!this.isActive()) return
    const expected = basename(this.path)
    const openedAt = performance.now()
    try {
      const watcher = watch(dirname(this.path), { persistent: false }, (_event, filename) => {
        if (this.watcher !== watcher) return
        if (filename !== null) {
          const actual = process.platform === 'win32' ? filename.toLowerCase() : filename
          const target = process.platform === 'win32' ? expected.toLowerCase() : expected
          if (actual !== target && !(actual.startsWith(`${target}.`) && actual.endsWith('.tmp'))) return
        }
        this.onChange()
      })
      this.watcher = watcher
      watcher.on('error', () => {
        if (this.watcher !== watcher) return
        this.stop()
        if (performance.now() - openedAt >= WATCHER_POLL_MS) this.watcherRetries = 0
        this.scheduleRecovery()
      })
    } catch {
      this.scheduleRecovery()
    }
  }

  private scheduleRecovery(): void {
    if (!this.isActive()) return
    const delay = WATCHER_RETRY_MS[this.watcherRetries]
    if (delay !== undefined) this.watcherRetries++
    this.watcherTimer = setTimeout(() => {
      this.watcherTimer = undefined
      this.onChange()
      if (delay !== undefined) this.start()
      else this.scheduleRecovery()
    }, delay ?? WATCHER_POLL_MS)
    this.watcherTimer.unref()
  }

  /** Close the active `FSWatcher` and clear any scheduled recovery timer. */
  stop(): void {
    const watcher = this.watcher
    this.watcher = undefined
    watcher?.close()
    clearTimeout(this.watcherTimer)
    this.watcherTimer = undefined
  }
}

/**
 * Cancel active playback/whisper/pending candidate and dispose playback resources for a removed pet.
 * @param runtime - Removed live pet runtime.
 * @param clearWhisper - Callback to clear any active whisper request on `runtime`.
 */
export function teardownRemovedRuntime(
  runtime: PetRuntime,
  clearWhisper: (runtime: PetRuntime, removal: 'now' | 'deferred' | 'none') => void,
): void {
  if (runtime.command) runtime.playback.requestCancel(runtime.command, 'renderer-invalidated')
  if (runtime.pending) runtime.pending.revoked = true
  clearWhisper(runtime, 'deferred')
  replacePending(runtime)
  runtime.ready = false
  runtime.generation++
  runtime.playback.dispose()
}

/**
 * Resolve an optional pet identifier against live runtimes (`LEGACY_PET_ID` preferred).
 * @param runtimes - Live pet runtimes keyed by pet ID.
 * @param petId - Optional caller-supplied pet ID.
 * @returns Resolved {@link PetId}, or `undefined` when no pets exist.
 */
export function resolveOptionalRuntimePetId(
  runtimes: ReadonlyMap<PetId, PetRuntime>,
  petId: PetId | string | undefined,
): PetId | undefined {
  if (petId !== undefined) return parsePetId(petId)
  return runtimes.has(LEGACY_PET_ID) ? LEGACY_PET_ID : [...runtimes.keys()][0]
}

/**
 * Resolve an optional pet identifier against a durable collection snapshot.
 * @param collection - Persisted pet collection state.
 * @param petId - Optional caller-supplied pet ID.
 * @returns Resolved {@link PetId}, or `undefined` when the collection is empty.
 */
export function resolveCollectionTargetPetId(
  collection: PetCollectionState,
  petId: PetId | string | undefined,
): PetId | undefined {
  if (petId !== undefined) return parsePetId(petId)
  if (Object.hasOwn(collection.pets, LEGACY_PET_ID)) return LEGACY_PET_ID
  const firstKey = Object.keys(collection.pets)[0]
  return firstKey === undefined ? undefined : parsePetId(firstKey)
}

/**
 * Build the updated {@link PetState} recording a surfaced digest timestamp, or `undefined` if already current.
 * @param current - Current persisted pet state.
 * @param cleanId - Trimmed surfaced digest item identifier.
 * @param atMs - Timestamp when the digest item surfaced, in epoch milliseconds.
 * @returns Updated {@link PetState} with incremented revision, or `undefined` if unchanged.
 */
export function buildNextSurfacedDigestState(
  current: PetState,
  cleanId: string,
  atMs: number,
): PetState | undefined {
  const merged: Record<string, number> = { ...(current.surfacedDigestIds ?? {}) }
  const existingAt = merged[cleanId]
  if (existingAt !== undefined && existingAt >= atMs) return undefined
  merged[cleanId] = atMs
  const pruned = pruneSurfacedDigestIds(merged, Math.max(Date.now(), atMs))
  const next: PetState = {
    ...structuredClone(current),
    revision: current.revision + 1,
    ...(pruned === undefined ? {} : { surfacedDigestIds: pruned }),
  }
  if (pruned === undefined) delete next.surfacedDigestIds
  return next
}

/**
 * Apply or clear a sanitized transient mood label on the target runtime.
 * @param runtimes - Live pet runtimes keyed by pet ID.
 * @param petId - Target pet ID, or `undefined` for the primary pet.
 * @param moodLabel - Transient mood label to apply, or `undefined` to clear.
 * @returns Applied sanitized mood label, or `undefined` when cleared or pet missing.
 */
export function applyRuntimeMoodLabel(
  runtimes: ReadonlyMap<PetId, PetRuntime>,
  petId: PetId | string | undefined,
  moodLabel: string | undefined,
): string | undefined {
  const targetId = resolveOptionalRuntimePetId(runtimes, petId)
  if (targetId === undefined) return undefined
  const runtime = runtimes.get(targetId)
  if (runtime === undefined) return undefined
  const next = sanitizeMoodLabel(moodLabel)
  runtime.moodLabel = next
  return next
}

/**
 * Check whether explicit user-initiated sleep is active on the target pet (or any pet when omitted).
 * @param runtimes - Live pet runtimes keyed by pet ID.
 * @param petId - Optional target pet ID; checks all pets when omitted.
 * @returns `true` when the target pet (or any pet) is in explicit user sleep.
 */
export function isRuntimeUserSleeping(
  runtimes: ReadonlyMap<PetId, PetRuntime>,
  petId?: PetId | string,
): boolean {
  if (petId !== undefined) return runtimes.get(parsePetId(petId))?.userSleeping === true
  for (const runtime of runtimes.values()) {
    if (runtime.userSleeping === true) return true
  }
  return false
}

/**
 * Record an in-memory tactile gesture, treat, or sleep/wake transition on an enabled pet runtime.
 * @param runtimes - Live pet runtimes keyed by pet ID.
 * @param petId - Target pet ID, or `undefined` for the primary pet.
 * @param action - Interactive tactile, feeding, or sleep/wake action name.
 * @returns `true` if the target pet exists and is enabled.
 */
export function recordRuntimePetInteraction(
  runtimes: ReadonlyMap<PetId, PetRuntime>,
  petId: PetId | string | undefined,
  action: 'sleep' | 'wake' | 'feed' | 'drink' | 'petting' | 'poke' | 'tickle' | 'soothe',
): boolean {
  const targetId = resolveOptionalRuntimePetId(runtimes, petId)
  if (targetId === undefined) return false
  const runtime = runtimes.get(targetId)
  if (runtime === undefined || !runtime.state.enabled) return false
  runtime.lastInteractionAt = Date.now()
  runtime.lastInteractionKind = action
  runtime.userSleeping = action === 'sleep'
  return true
}

/**
 * Resolve the action catalog for either the current or pending appearance of `runtime`.
 * @param runtime - Target live pet runtime.
 * @param id - Appearance ID to inspect.
 * @param version - Appearance version to inspect.
 * @returns Action catalog for the matching current or pending appearance.
 */
export function projectCatalogForRuntime(runtime: PetRuntime, id: string, version: string): PetCatalog {
  const current = runtime.appearance
  const selected = runtime.state.appearance
  if (current && selected && current.id === id && current.version === version) {
    return buildPetCatalog(current, selected.revision)
  }
  const pending = runtime.pending
  if (pending && !pending.revoked && pending.appearance.id === id && pending.appearance.version === version) {
    return buildPetCatalog(pending.appearance, pending.next.appearance.revision)
  }
  throw new Error('pet: catalog appearance not current or pending')
}

/**
 * Validate a growth stage transition request and build the next candidate {@link PetState}.
 * @param params - Runtime, current state, target stage, idempotency event ID, and limits.
 * @returns Duplicate marker when already processed, or next candidate state.
 */
export function buildGrowthTransitionState(params: {
  readonly runtime: PetRuntime
  readonly current: PetState
  readonly targetStageId: string
  readonly eventId: string
  readonly expectedRevision: number
  readonly maxGrowthEvents: number
}): { readonly duplicate: true } | { readonly duplicate: false; readonly next: PetState } {
  const { runtime, current, targetStageId, eventId, expectedRevision, maxGrowthEvents } = params
  const previous = current.processedGrowthEvents.find(row => row.id === eventId)
  if (previous) {
    if (previous.targetStageId !== targetStageId) throw new Error('pet: growth event identity mismatch')
    return { duplicate: true }
  }
  if (runtime.pending) throw new Error('pet: pending appearance confirmation')
  if (current.revision !== expectedRevision) throw new Error('pet: revision conflict')
  if (!current.growth.enabled) throw new Error('pet: growth disabled')
  if (!current.growth.stages.some(row => row.id === targetStageId)) throw new Error('pet: unknown growth stage')
  const next = updateState(current, { growth: { currentStageId: targetStageId } })
  next.processedGrowthEvents.push({ id: eventId, targetStageId })
  next.processedGrowthEvents = next.processedGrowthEvents.slice(-maxGrowthEvents)
  return { duplicate: false, next }
}

/**
 * Validate readiness/budget and create an accepted playback command record on `runtime`.
 * @param params - Runtime, identity, action name, command ID, work map, and snapshot budget.
 * @returns Newly created accepted {@link PlaybackRecord}.
 */
export function dispatchRuntimePlayback(params: {
  readonly runtime: PetRuntime
  readonly petId: PetId
  readonly session: SessionId
  readonly name: string
  readonly appearanceRevision: number
  readonly commandId: PetCommandId
  readonly work: ReadonlyMap<string, PetWorkEntry>
  readonly maxSnapshotBytes: number
}): PlaybackRecord {
  const { runtime, petId, session, name, appearanceRevision, commandId, work, maxSnapshotBytes } = params
  text(name)
  text(commandId)
  if (runtime.writing) throw new Error('pet: commit in progress; retry')
  if (!runtime.state.enabled || !runtime.ready || runtime.pending || !runtime.appearance || !runtime.state.appearance) {
    throw new Error('pet: renderer not ready')
  }
  if (runtime.state.appearance.revision !== appearanceRevision) throw new Error('pet: appearance revision conflict')
  if (!runtime.appearance.actions.some(row => row.name === name)) throw new Error('pet: unknown current action')
  const now = Date.now()
  const prospective: PlaybackRecord = {
    playbackId: brandString<PlaybackRecord['playbackId']>(`pb-${'z'.repeat(11)}-${'z'.repeat(11)}`),
    petId,
    sessionId: session,
    commandId,
    name,
    appearanceRevision,
    rendererGeneration: runtime.generation,
    status: 'accepted',
    createdAt: now,
    updatedAt: now,
    rendererTerminalReported: false,
  }
  assertPetViewBudget({ ...projectRuntimeView(runtime, work, maxSnapshotBytes), command: prospective }, maxSnapshotBytes)
  const record = runtime.playback.create({
    petId,
    sessionId: session,
    commandId,
    name,
    appearanceRevision,
    rendererGeneration: runtime.generation,
  })
  runtime.command = record
  return record
}

/**
 * Validate a renderer playback receipt against `runtime` and record it into `runtime.playback`.
 * @param runtime - Target live pet runtime.
 * @param petId - Expected pet ID owning `runtime`.
 * @param receipt - Playback lifecycle receipt reported by the renderer.
 * @returns Recorded {@link PlaybackOutcome} status.
 */
export function reportRuntimePlayback(runtime: PetRuntime, petId: PetId, receipt: PlaybackReport): PlaybackOutcome {
  if (receipt.petId !== petId) return 'identity-mismatch'
  const active = runtime.command
  if (!active || receipt.rendererGeneration !== runtime.generation || receipt.sessionId !== active.sessionId
    || receipt.appearanceRevision !== active.appearanceRevision) {
    return 'identity-mismatch'
  }
  if (typeof receipt.reason === 'string' && (Buffer.byteLength(receipt.reason) > 256 || hasAsciiControl(receipt.reason))) {
    return 'invalid'
  }
  return runtime.playback.report(receipt)
}

/**
 * Validate and stage a cloned pet collection root and runtime before atomic disk commit.
 * @param params - Collection read, template pet ID, validated name, expected revision, limits, assets, and work map.
 * @returns New pet ID, committed collection snapshot, initialized runtime, and serialized JSON.
 */
export async function stageAddedPetCollection(params: {
  readonly collection: PetCollectionRead
  readonly templateId: PetId
  readonly validName: string
  readonly expectedCollectionRevision: number
  readonly limits: PetLimits
  readonly assets: PetAssets
  readonly work: ReadonlyMap<string, PetWorkEntry>
}): Promise<{
  readonly petId: PetId
  readonly committed: PetCollectionRead
  readonly runtime: PetRuntime
  readonly serialized: string
}> {
  const { collection, templateId, validName, expectedCollectionRevision, limits, assets, work } = params
  if (collection.state.revision !== expectedCollectionRevision) throw new Error('pet: collection revision conflict')
  if (Object.keys(collection.state.pets).length >= limits.maxPets) throw new Error('pet: collection size limit')
  const template = collection.state.pets[templateId]
  if (template === undefined) throw new Error('pet: unknown template pet')
  const clone = buildClonedPetState(template, validName)
  const appearance = clone.appearance === null ? null : await assets.load(clone.appearance.id, clone.appearance.version)
  const petId = parsePetId(`pet-${randomUUID()}`)
  if (Object.hasOwn(collection.rawPets, petId)) throw new Error('pet: generated pet identity collision')
  const root = { format: 2, revision: collection.state.revision + 1, pets: { ...collection.rawPets, [petId]: clone } }
  const committed = parseCollection(root, limits)
  const committedPet = committed.state.pets[petId]
  if (committedPet === undefined) throw new Error('pet: committed pet missing')
  const runtime = createPetRuntime(committedPet, appearance, limits)
  const serialized = JSON.stringify(root) + '\n'
  try {
    assertPetCollectionBudget(buildCollectionSummary(committed.state), limits.maxSnapshotBytes)
    assertPetWriteBudget(projectRuntimeView(runtime, work, limits.maxSnapshotBytes), clone.profile.workEnabled, limits.maxSnapshotBytes)
    return { petId, committed, runtime, serialized }
  } catch (error) {
    runtime.playback.dispose()
    throw error
  }
}

/**
 * Validate and stage a pet-removal collection root before atomic disk commit.
 * @param params - Collection read, pet ID to remove, expected revision, and collection limits.
 * @returns Committed collection snapshot and serialized JSON.
 */
export function stageRemovedPetCollection(params: {
  readonly collection: PetCollectionRead
  readonly petId: PetId
  readonly expectedCollectionRevision: number
  readonly limits: PetLimits
}): { readonly committed: PetCollectionRead; readonly serialized: string } {
  const { collection, petId, expectedCollectionRevision, limits } = params
  if (collection.state.revision !== expectedCollectionRevision) throw new Error('pet: collection revision conflict')
  if (!Object.hasOwn(collection.state.pets, petId)) throw new Error('pet: unknown pet')
  if (Object.keys(collection.state.pets).length <= 1) throw new Error('pet: cannot remove the last pet')
  const pets = Object.fromEntries(Object.entries(collection.rawPets).filter(([key]) => key !== petId))
  const root = { format: 2, revision: collection.state.revision + 1, pets }
  const committed = parseCollection(root, limits)
  assertPetCollectionBudget(buildCollectionSummary(committed.state), limits.maxSnapshotBytes)
  return { committed, serialized: JSON.stringify(root) + '\n' }
}
