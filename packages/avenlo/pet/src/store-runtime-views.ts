/**
 * Pet runtime state structures, collection/runtime view projection, byte-budget checks,
 * external disk-reconcile helpers, startup greeting builder, and work-state arbitration
 * extracted from {@link PetStore}. Strictly acyclic: never imports `store.ts`.
 */
import { randomUUID } from 'node:crypto'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Session } from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { ValidatedAppearance } from './appearance.ts'
import type { PetAssets } from './assets.ts'
import {
  parsePetId,
  type PetCollectionRead,
  type PetCollectionState,
} from './collection.ts'
import { PlaybackStore } from './playback.ts'
import { pickDefined } from './shared.ts'
import {
  buildStartupGreeting,
  parseState,
  startupGreetingSettings,
  text,
  updateState,
  type PetState,
} from './state.ts'
import { stageAddedPetCollectionRoot } from './store-collection-views.ts'
export {
  applyRuntimeMoodLabel,
  buildClonedPetState,
  buildNextSurfacedDigestState,
  collectionReferencesAppearance,
  isRuntimeUserSleeping,
  projectCachedCollectionView,
  projectCachedDesktopInteraction,
  projectPluginStateCollectionView,
  recordRuntimePetInteraction,
  resolveCollectionTargetPetId,
  resolveOptionalRuntimePetId,
  stageRemovedPetCollection,
  type PetPluginStateSummary,
  type PetPluginStateView,
  type PetRuntimeInteractionHolder,
  type PetRuntimeMoodHolder,
  type PetRuntimeSleepHolder,
  type PetRuntimeStateHolder,
} from './store-collection-views.ts'
export { loadOrInitializeCollectionInCoreDb, readPetStatePayload, writePetStatePayload } from './store-persistence.ts'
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
  PetCommandId,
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
  workEntryKeepMs,
  type PetWorkEntry,
  type PetWorkState,
} from './work.ts'

/** Pending appearance candidate awaiting renderer decode confirmation. */
export interface Pending {
  requestId: string
  expected: number
  previousGeneration: number
  next: PetState & { appearance: NonNullable<PetState['appearance']> }
  appearance: ValidatedAppearance
  origin: 'growth' | 'appearance'
  phase: 'prepared' | 'committing'
  revoked: boolean
  timer?: ReturnType<typeof setTimeout> | undefined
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

/**
 * Replace `runtime.pending` while releasing any previously held candidate asset lease.
 * @param runtime - Target live pet runtime.
 * @param next - New pending appearance candidate, or `undefined` to clear.
 */
export function replacePending(runtime: PetRuntime, next?: Pending): void {
  const previous = runtime.pending
  if (previous?.timer !== undefined) {
    clearTimeout(previous.timer)
    previous.timer = undefined
  }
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
    ...pickDefined({ workSessions: workSessions.length > 0 ? workSessions : undefined }),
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
      ...pickDefined({ lines: runtime.state.profile.startupGreeting?.lines, moodLabel: effectiveMood }),
      ...(greetingOptions?.random === undefined ? { cursor: nextCursor } : { random: greetingOptions.random }),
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
      const id = parsePetId(key)
      const previous = runtimes.get(id)
      if (previous && JSON.stringify(previous.state) === JSON.stringify(state)) continue
      if (previous && state.revision <= previous.state.revision) {
        throw new RemoteError('pet/revision-conflict', 'pet: external pet revision conflict', {})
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
    if (added) {
      runtimes.set(id, runtime)
      continue
    }
    const previous = runtime.state
    // A coalesced external revision may have hidden and re-shown this pet between snapshots.
    if (runtime.whisper !== undefined && runtime.whisper.result === undefined) clearWhisper(runtime, 'deferred')
    const oldAppearance = previous.appearance
    const nextAppearance = state.appearance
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
    for (const [sessionId, entry] of this.work) {
      const keepMs = workEntryKeepMs(sessionId, entry)
      if (keepMs === undefined) continue
      const expiresAt = entry.updatedAt + keepMs + 1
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
        const keepMs = workEntryKeepMs(sessionId, entry)
        if (keepMs !== undefined && now - entry.updatedAt > keepMs) {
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

/**
 * Invalidate active playback command, clear deferred whisper, reset sleep/ready flags, and advance generation.
 * @param runtime - Target live pet runtime.
 * @param clearWhisper - Callback to clear any active whisper request on `runtime`.
 */
export function resetRuntimePlaybackState(
  runtime: PetRuntime,
  clearWhisper: (runtime: PetRuntime, removal: 'now' | 'deferred' | 'none') => void,
): void {
  if (runtime.command) {
    runtime.playback.invalidate(runtime.command, 'renderer-invalidated')
    runtime.command = null
  }
  clearWhisper(runtime, 'deferred')
  runtime.userSleeping = false
  runtime.ready = false
  runtime.generation++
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
  if (runtime.pending) runtime.pending.revoked = true
  resetRuntimePlaybackState(runtime, clearWhisper)
  replacePending(runtime)
  runtime.playback.dispose()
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
  if (current.revision !== expectedRevision) {
    throw new RemoteError(
      'pet/revision-conflict',
      `pet: revision conflict (current revision: ${String(current.revision)}, expected_revision: ${String(expectedRevision)})`,
      {},
    )
  }
  if (!current.growth.enabled) throw new Error('pet: growth disabled')
  if (!current.growth.stages.some(row => row.id === targetStageId)) {
    const stages = current.growth.stages.map(row => row.id)
    throw new Error(`pet: unknown growth stage "${targetStageId}" (available stages: ${stages.length > 0 ? stages.join(', ') : 'none'})`)
  }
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
  if (runtime.state.appearance.revision !== appearanceRevision) {
    throw new RemoteError(
      'pet/revision-conflict',
      `pet: appearance revision conflict (current appearance_revision: ${String(runtime.state.appearance.revision)}, got: ${String(appearanceRevision)})`,
      {},
    )
  }
  if (!runtime.appearance.actions.some(row => row.name === name)) {
    const actions = runtime.appearance.actions.map(row => row.name)
    throw new Error(`pet: unknown current action "${name}" (available actions: ${actions.length > 0 ? actions.join(', ') : 'none'})`)
  }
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
  const { limits, work } = params
  const { petId, committed, committedPet, appearance, clone, serialized } = await stageAddedPetCollectionRoot(params)
  const runtime = createPetRuntime(committedPet, appearance, limits)
  try {
    assertPetWriteBudget(
      projectRuntimeView(runtime, work, limits.maxSnapshotBytes),
      clone.profile.workEnabled,
      limits.maxSnapshotBytes,
    )
    return { petId, committed, runtime, serialized }
  } catch (error) {
    runtime.playback.dispose()
    throw error
  }
}
