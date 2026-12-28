/**
 * Fail-safe bridge connecting companion relationship progression (`'avenlo/companion-relationship-changed'`
 * events and `avenloCompanion.relationshipSummary(nowMs)`) to monotonic, idempotent desktop pet stage growth.
 */
import type { Context } from '@deepseek-ai/cordis'
import { debugPetOptionalError } from './ephemeral-chat.ts'
import { readCompanionService, type OptionalServiceReader } from './service-contracts.ts'
import { finiteNumber, isRecord, nonEmptyTrimmed, pickDefined } from './shared.ts'
import { PET_OWNER_SESSION, type PetStore } from './store.ts'
import type { PetGrowthStage, PetView } from './types.ts'

/** Event name broadcast by `avenlo-companion` when relationship stage or milestones advance. */
export const COMPANION_RELATIONSHIP_CHANGED_EVENT = 'avenlo/companion-relationship-changed'
/** Deterministic idempotency prefix for companion-driven pet stage transitions. */
export const COMPANION_REL_STAGE_EVENT_PREFIX = 'companion-rel-stage:'

/** Normalized companion relationship snapshot accepted from events or `relationshipSummary()`. */
export interface CompanionRelationshipSnapshot {
  readonly stageId?: string
  readonly stageIndex?: number
  readonly stageLabel?: string
  readonly score?: number
  readonly companionDays?: number
  readonly unlockedMilestoneIds?: readonly string[]
}

/** Monotonic target stage resolution paired with its deterministic `store.growFor` event ID. */
export interface ResolvedPetGrowthTarget {
  readonly targetStage: PetGrowthStage
  readonly targetIndex: number
  readonly eventId: string
}

/** Construction options for {@link createRelationshipGrowthBridge}. */
export interface RelationshipGrowthBridgeOptions {
  readonly ctx: Context
  readonly store: PetStore
  readonly signal: AbortSignal
  readonly now?: () => number
}

/** Active lifecycle handle returned by {@link createRelationshipGrowthBridge}. */
export interface RelationshipGrowthBridge {
  syncSnapshot(rawSnapshot: unknown): Promise<number>
  syncFromCompanion(reader?: OptionalServiceReader): Promise<number>
  dispose(): void
}

const STAGE_ID_TO_INDEX: Readonly<Record<string, number>> = {
  acquaintance: 0,
  warming: 1,
  partner: 2,
  tacit: 3,
  soulmate: 4,
}

type DynamicEventOnFn = (
  event: string,
  listener: (...args: unknown[]) => void,
  options?: { global?: boolean },
) => () => boolean

/**
 * Normalize an arbitrary event payload or `companion.relationshipSummary()` return object
 * into a bounded {@link CompanionRelationshipSnapshot}.
 * @param raw - Unknown event payload or summary snapshot.
 * @returns Normalized snapshot when at least one stage/score signal is present; otherwise `undefined`.
 */
export function parseRelationshipSnapshot(raw: unknown): CompanionRelationshipSnapshot | undefined {
  if (!isRecord(raw)) return undefined
  const stageId = nonEmptyTrimmed(raw.stageId)
  const stageIndex = finiteNumber(raw.stageIndex)
  const stageLabel = nonEmptyTrimmed(raw.stageLabel)
  const score = finiteNumber(raw.score)
  const companionDays = finiteNumber(raw.companionDays)
  let unlockedMilestoneIds: readonly string[] | undefined
  if (Array.isArray(raw.unlockedMilestoneIds)) {
    unlockedMilestoneIds = raw.unlockedMilestoneIds.filter(
      (entry): entry is string => typeof entry === 'string' && entry.trim().length > 0,
    )
  } else if (Array.isArray(raw.milestones)) {
    const ids: string[] = []
    for (const item of raw.milestones) {
      if (isRecord(item) && item.achieved === true) {
        const id = nonEmptyTrimmed(item.id)
        if (id !== undefined) ids.push(id)
      }
    }
    if (ids.length > 0) unlockedMilestoneIds = ids
  }
  if (stageIndex === undefined && score === undefined && stageId === undefined) return undefined
  return pickDefined({ stageId, stageIndex, stageLabel, score, companionDays, unlockedMilestoneIds })
}

/**
 * Map a companion relationship snapshot to a zero-based progression index aligned with
 * `avenlo-companion`'s 5 stages (`acquaintance: 0`, `warming: 1`, `partner: 2`, `tacit: 3`, `soulmate: 4`).
 * Prefers explicit `stageIndex`, then canonical `stageId`, then fallback score bands
 * (`0..19 -> 0`, `20..44 -> 1`, `45..69 -> 2`, `70..89 -> 3`, `90+ -> 4`).
 * @param snapshot - Normalized relationship snapshot.
 * @returns Non-negative stage index, or `undefined` when the snapshot carries no stage/score signal.
 */
export function resolveRelationshipStageIndex(
  snapshot: CompanionRelationshipSnapshot | undefined,
): number | undefined {
  if (snapshot === undefined) return undefined
  if (typeof snapshot.stageIndex === 'number' && Number.isFinite(snapshot.stageIndex)) {
    return Math.max(0, Math.trunc(snapshot.stageIndex))
  }
  if (typeof snapshot.stageId === 'string') {
    const key = snapshot.stageId.trim().toLowerCase()
    if (Object.hasOwn(STAGE_ID_TO_INDEX, key)) return STAGE_ID_TO_INDEX[key]
  }
  if (typeof snapshot.score === 'number' && Number.isFinite(snapshot.score)) {
    if (snapshot.score >= 90) return 4
    if (snapshot.score >= 70) return 3
    if (snapshot.score >= 45) return 2
    if (snapshot.score >= 20) return 1
    return 0
  }
  return undefined
}

/**
 * Pure monotonic resolver mapping companion relationship progression to the next pet growth stage.
 * Never regresses an already-advanced pet and skips whenever growth is disabled, stages are empty,
 * or a pending appearance candidate awaits confirmation.
 * @param petView - Current pet view (or minimal `growth` + `pendingAppearance` slice).
 * @param relationshipSnapshot - Normalized relationship snapshot.
 * @returns Target stage and deterministic `eventId`, or `undefined` when no growth should occur.
 */
export function resolveTargetPetGrowthStage(
  petView: Pick<PetView, 'growth' | 'pendingAppearance'>,
  relationshipSnapshot: CompanionRelationshipSnapshot | undefined,
): ResolvedPetGrowthTarget | undefined {
  if (!petView.growth.enabled || petView.growth.stages.length === 0 || petView.pendingAppearance !== null) {
    return undefined
  }
  const rawIndex = resolveRelationshipStageIndex(relationshipSnapshot)
  if (rawIndex === undefined) return undefined
  const targetIndex = Math.max(0, Math.min(petView.growth.stages.length - 1, rawIndex))
  const currentIndex = petView.growth.currentStageId === null
    ? -1
    : petView.growth.stages.findIndex(stage => stage.id === petView.growth.currentStageId)
  if (targetIndex <= currentIndex) return undefined
  const targetStage = petView.growth.stages[targetIndex]
  if (targetStage === undefined) return undefined
  return {
    targetStage,
    targetIndex,
    eventId: `${COMPANION_REL_STAGE_EVENT_PREFIX}${targetStage.id}`,
  }
}

/**
 * Subscribe to `'avenlo/companion-relationship-changed'` without re-declaring the event on Cordis `Events`.
 * @param ctx - Host Cordis context.
 * @param listener - Callback receiving parsed relationship snapshots.
 * @param options - Optional Cordis event options (defaults to `{ global: true }`).
 * @returns Disposer detaching the listener.
 */
export function subscribeCompanionRelationshipChanged(
  ctx: Context,
  listener: (snapshot: CompanionRelationshipSnapshot) => void,
  options: { global?: boolean } = { global: true },
): () => boolean {
  const rawOn: unknown = Reflect.get(ctx, 'on')
  if (typeof rawOn !== 'function') return () => false
  const register = rawOn as DynamicEventOnFn
  return register.call(
    ctx,
    COMPANION_RELATIONSHIP_CHANGED_EVENT,
    (payload: unknown) => {
      const parsed = parseRelationshipSnapshot(payload)
      if (parsed !== undefined) listener(parsed)
    },
    options,
  )
}

/**
 * Create a serialized, fail-safe bridge syncing companion relationship changes into `PetStore.growFor`.
 * Revision/pending conflicts and optional service failures are debug-logged and never throw.
 * @param options - Host context, pet store, plugin abort signal, and optional clock.
 * @returns Bridge handle with `syncSnapshot`, `syncFromCompanion`, and `dispose`.
 */
export function createRelationshipGrowthBridge(
  options: RelationshipGrowthBridgeOptions,
): RelationshipGrowthBridge {
  const { ctx, store, signal } = options
  const now = options.now ?? Date.now
  let disposed = false
  let queue: Promise<void> = Promise.resolve()

  const isStopped = (): boolean => disposed || signal.aborted

  const applySnapshot = async (snapshot: CompanionRelationshipSnapshot): Promise<number> => {
    if (isStopped()) return 0
    let pets: ReturnType<PetStore['cachedCollectionView']>['pets']
    try {
      pets = store.cachedCollectionView().pets
    } catch (error: unknown) {
      debugPetOptionalError(ctx, 'relationship-growth-collection', error)
      return 0
    }
    let evolved = 0
    for (const pet of pets) {
      if (isStopped()) break
      let view: PetView
      try {
        view = store.viewFor(pet.petId)
      } catch (error: unknown) {
        debugPetOptionalError(ctx, 'relationship-growth-view', error)
        continue
      }
      const target = resolveTargetPetGrowthStage(view, snapshot)
      if (target === undefined) continue
      try {
        await store.growFor(pet.petId, PET_OWNER_SESSION, target.targetStage.id, target.eventId, view.revision, signal)
        evolved += 1
      } catch (error: unknown) {
        debugPetOptionalError(ctx, 'relationship-growth-sync', error)
      }
    }
    return evolved
  }

  const syncSnapshot = (rawSnapshot: unknown): Promise<number> => {
    if (disposed || signal.aborted) return Promise.resolve(0)
    const parsed = parseRelationshipSnapshot(rawSnapshot)
    if (parsed === undefined) return Promise.resolve(0)
    const next = queue.then(() => applySnapshot(parsed))
    queue = next.then(() => undefined, () => undefined)
    return next
  }

  const syncFromCompanion = (reader: OptionalServiceReader = ctx): Promise<number> => {
    if (disposed || signal.aborted) return Promise.resolve(0)
    const companion = readCompanionService(reader)
    if (typeof companion?.relationshipSummary !== 'function') return Promise.resolve(0)
    try {
      return syncSnapshot(companion.relationshipSummary(now()))
    } catch (error: unknown) {
      debugPetOptionalError(ctx, 'relationship-growth-read-summary', error)
      return Promise.resolve(0)
    }
  }

  const offEvent = subscribeCompanionRelationshipChanged(ctx, (snapshot) => {
    if (!disposed && !signal.aborted) void syncSnapshot(snapshot)
  }, { global: true })

  return {
    syncSnapshot,
    syncFromCompanion,
    dispose: () => {
      if (disposed) return
      disposed = true
      offEvent()
    },
  }
}
