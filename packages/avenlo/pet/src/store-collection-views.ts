/**
 * Multi-pet collection view projections, target pet resolution, transient runtime mood/sleep
 * helpers, surfaced-digest state builders, and collection staging helpers extracted from
 * `store-runtime-views.ts`. Strictly acyclic: never imports `store.ts` or `store-runtime-views.ts`.
 */
import { randomUUID } from 'node:crypto'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { ValidatedAppearance } from './appearance.ts'
import type { PetAssets } from './assets.ts'
import {
  LEGACY_PET_ID,
  parseCollection,
  parsePetId,
  type PetCollectionRead,
  type PetCollectionState,
} from './collection.ts'
import {
  applyMoodLabel as sanitizeMoodLabel,
  desktopInteractionSettings,
  pruneSurfacedDigestIds,
  type PetState,
} from './state.ts'
import {
  assertPetCollectionBudget,
  buildCollectionSummary,
} from './store-text-helpers.ts'
import type {
  PetCollectionView,
  PetDesktopInteractionConfig,
  PetId,
  PetLimits,
} from './types.ts'

/** Minimal structural runtime slice carrying durable pet state. */
export interface PetRuntimeStateHolder {
  readonly state: PetState
}

/** Minimal structural runtime slice carrying transient mood label state. */
export interface PetRuntimeMoodHolder {
  moodLabel?: string | undefined
}

/** Minimal structural runtime slice carrying explicit user-sleep state. */
export interface PetRuntimeSleepHolder {
  readonly userSleeping?: boolean | undefined
}

/** Minimal structural runtime slice updated by tactile/feeding/sleep interactions. */
export interface PetRuntimeInteractionHolder {
  readonly state: PetState
  userSleeping?: boolean | undefined
  lastInteractionAt?: number | undefined
  lastInteractionKind?: string | undefined
}

/** KV-Cache-stable LLM-facing pet summary omitting volatile `placement` coordinates and monotonic `revision`. */
export interface PetPluginStateSummary {
  readonly petId: PetId
  readonly name: string
  readonly enabled: boolean
  readonly appearance: { readonly id: string; readonly version: string; readonly revision: number } | null
  readonly growth: { readonly enabled: boolean; readonly currentStageId: string | null }
}

/** Bounded global `pluginState` collection snapshot stable across desktop drag/placement/revision churn. */
export interface PetPluginStateView {
  readonly pets: readonly PetPluginStateSummary[]
}

/**
 * Strip volatile desktop `placement` coordinates and monotonic `revision` counters from a collection view
 * before publishing to global LLM-facing `pluginState`. Full `placement` and `revision` remain on UI Remote / IPC.
 * @param collection - Full in-memory pet collection summary.
 * @returns KV-Cache-stable projection for `avenlo-pet` `pluginState`.
 */
export function projectPluginStateCollectionView(
  collection: PetCollectionView,
): PetPluginStateView {
  return {
    pets: collection.pets.map(({ petId, name, enabled, appearance, growth }) => ({
      petId,
      name,
      enabled,
      appearance: appearance === null ? null : { ...appearance },
      growth: { ...growth },
    })),
  }
}

/**
 * Project an in-memory collection summary directly from live runtimes without touching disk.
 * @param collectionRevision - Current collection revision counter.
 * @param runtimes - Live pet runtimes keyed by pet ID.
 * @returns Collection summary view for UI Remote / IPC consumers.
 */
export function projectCachedCollectionView(
  collectionRevision: number,
  runtimes: ReadonlyMap<PetId, PetRuntimeStateHolder>,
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
  runtimes: ReadonlyMap<PetId, PetRuntimeStateHolder>,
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
 * Resolve an optional pet identifier against live runtimes (`LEGACY_PET_ID` preferred).
 * @param runtimes - Live pet runtimes keyed by pet ID.
 * @param petId - Optional caller-supplied pet ID.
 * @returns Resolved {@link PetId}, or `undefined` when no pets exist.
 */
export function resolveOptionalRuntimePetId(
  runtimes: ReadonlyMap<PetId, unknown>,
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
  runtimes: ReadonlyMap<PetId, PetRuntimeMoodHolder>,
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
  runtimes: ReadonlyMap<PetId, PetRuntimeSleepHolder>,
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
  runtimes: ReadonlyMap<PetId, PetRuntimeInteractionHolder>,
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

/** Validated pre-runtime staging payload for adding a cloned pet to the collection. */
export interface StagedAddedPetRoot {
  readonly petId: PetId
  readonly committed: PetCollectionRead
  readonly committedPet: PetState
  readonly appearance: ValidatedAppearance | null
  readonly clone: PetState
  readonly serialized: string
}

/**
 * Validate collection revision/limits, clone the template pet, load its appearance asset,
 * and verify the collection summary budget before instantiating a live runtime.
 * @param params - Collection read, template pet ID, validated name, expected revision, limits, and asset store.
 * @returns Staged collection root, new pet ID, loaded appearance, and serialized JSON.
 */
export async function stageAddedPetCollectionRoot(params: {
  readonly collection: PetCollectionRead
  readonly templateId: PetId
  readonly validName: string
  readonly expectedCollectionRevision: number
  readonly limits: PetLimits
  readonly assets: PetAssets
}): Promise<StagedAddedPetRoot> {
  const { collection, templateId, validName, expectedCollectionRevision, limits, assets } = params
  if (collection.state.revision !== expectedCollectionRevision) {
    throw new RemoteError('pet/revision-conflict', 'pet: collection revision conflict', {})
  }
  if (Object.keys(collection.state.pets).length >= limits.maxPets) {
    throw new Error('pet: collection size limit')
  }
  const template = collection.state.pets[templateId]
  if (template === undefined) throw new Error('pet: unknown template pet')
  const clone = buildClonedPetState(template, validName)
  const appearance = clone.appearance === null
    ? null
    : await assets.load(clone.appearance.id, clone.appearance.version)
  const petId = parsePetId(`pet-${randomUUID()}`)
  if (Object.hasOwn(collection.rawPets, petId)) {
    throw new Error('pet: generated pet identity collision')
  }
  const root = {
    format: 2,
    revision: collection.state.revision + 1,
    pets: { ...collection.rawPets, [petId]: clone },
  }
  const committed = parseCollection(root, limits)
  const committedPet = committed.state.pets[petId]
  if (committedPet === undefined) throw new Error('pet: committed pet missing')
  assertPetCollectionBudget(buildCollectionSummary(committed.state), limits.maxSnapshotBytes)
  return {
    petId,
    committed,
    committedPet,
    appearance,
    clone,
    serialized: JSON.stringify(root) + '\n',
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
  if (collection.state.revision !== expectedCollectionRevision) {
    throw new RemoteError('pet/revision-conflict', 'pet: collection revision conflict', {})
  }
  if (!Object.hasOwn(collection.state.pets, petId)) {
    throw new Error('pet: unknown pet')
  }
  if (Object.keys(collection.state.pets).length <= 1) {
    throw new Error('pet: cannot remove the last pet')
  }
  const pets = Object.fromEntries(Object.entries(collection.rawPets).filter(([key]) => key !== petId))
  const root = { format: 2, revision: collection.state.revision + 1, pets }
  const committed = parseCollection(root, limits)
  assertPetCollectionBudget(buildCollectionSummary(committed.state), limits.maxSnapshotBytes)
  return { committed, serialized: JSON.stringify(root) + '\n' }
}
