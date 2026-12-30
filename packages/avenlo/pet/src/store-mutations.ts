/** Transactional mutation, appearance confirmation, growth, and lease workflows for `PetStore`. */
import { randomUUID } from 'node:crypto'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { ValidatedAppearance } from './appearance.ts'
import type { PetAssets } from './assets.ts'
import { AutomaticWhisperLease } from './automatic-whisper-lease.ts'
import { LEGACY_PET_ID, parseCollection, parsePetId, type PetCollectionRead, type PetCollectionState } from './collection.ts'
import type { PetCoreDb } from './core-db-client.ts'
import { automaticWhisperSettings, parseState, text, updateState, type PetState } from './state.ts'
import type { PetRefreshController } from './store-persistence.ts'
import {
  assertImportAppearanceCandidateBudget, buildGrowthTransitionState, buildNextSurfacedDigestState,
  collectionReferencesAppearance, projectPendingCandidateView, replacePending,
  resolveCollectionTargetPetId, resolveOptionalRuntimePetId, stageAddedPetCollection,
  stageRemovedPetCollection, teardownRemovedRuntime, type Pending, type PetRuntime,
} from './store-runtime-views.ts'
import {
  assertPetCollectionBudget, assertPetViewBudget, assertPetWriteBudget, buildCollectionSummary,
  mergeProactiveProfile, validateProactiveSettingsPatch, type ProactiveSettingsPatch,
} from './store-text-helpers.ts'
import type { PetStoreViewNotifier } from './store-view-helpers.ts'
import type { PetWhisperCoordinator } from './store-whisper-chat.ts'
import type {
  PetAsset, PetCollectionView, PetCustomAppearance, PetId, PetLimits, PetUpdate, PetView, PlaybackRecord,
} from './types.ts'
import type { PetWorkEntry } from './work.ts'

const TERMINAL_PLAYBACK = ['ended', 'failed', 'cancelled'] as const
/** 候选形象等待渲染器解码确认的超时上限，避免丢失确认或崩溃导致永久未就绪。 */
export const PENDING_APPEARANCE_TIMEOUT_MS = 30_000

export interface PetStoreMutationHost {
  readonly coreDb: PetCoreDb
  readonly assets: PetAssets
  readonly limits: PetLimits
  readonly runtimes: Map<PetId, PetRuntime>
  readonly whispers: PetWhisperCoordinator<PetRuntime>
  readonly viewNotifier: PetStoreViewNotifier
  readonly sync: PetRefreshController
  isClosed(): boolean
  isDisposed(): boolean
  live(): void
  getCollection(): PetCollectionState
  workEntries(): ReadonlyMap<string, PetWorkEntry>
  runtime(petId: PetId): PetRuntime
  viewFor(petId: PetId): PetView
  runtimeView(runtime: PetRuntime): PetView
  candidateView(runtime: PetRuntime, next: PetState, appearance: ValidatedAppearance | null): PetView
  changedPet(runtime: PetRuntime, kind?: 'runtime' | 'persisted'): PetView
  invalidate(runtime: PetRuntime): void
  needsPetRefresh(petId: PetId): boolean
  refreshFromDb(signal: AbortSignal): Promise<void>
  persistCollection(serialized: string, state: PetCollectionState): Promise<void>
  locked<T>(signal: AbortSignal, operation: (collection: PetCollectionRead) => Promise<T> | T): Promise<T>
  lockedFor<T>(
    petId: PetId, runtime: PetRuntime, signal: AbortSignal,
    operation: (current: PetState, collection: PetCollectionRead) => Promise<T>,
  ): Promise<T>
  withPreparedPet<T>(petId: PetId, signal: AbortSignal, run: (id: PetId, runtime: PetRuntime) => Promise<T>): Promise<T>
}

function compareRevision(current: PetState, expected: number): void {
  if (current.revision !== expected) {
    throw new RemoteError('pet/revision-conflict', 'pet: revision conflict', {})
  }
}

function wasRevoked(pending: Pending): boolean {
  return pending.revoked
}

/** Commit a validated single-pet state change atomically into `avenlo-core.sqlite` and runtime memory. */
async function commitPetState(
  host: PetStoreMutationHost,
  petId: PetId,
  runtime: PetRuntime,
  next: PetState,
  appearance: ValidatedAppearance | null,
  signal: AbortSignal,
  collection: PetCollectionRead,
  preparedLease?: Pending,
): Promise<PetView> {
  const valid = parseState(next, host.limits)
  assertPetWriteBudget(host.candidateView(runtime, valid, appearance), valid.profile.workEnabled, host.limits.maxSnapshotBytes)
  signal.throwIfAborted()
  host.live()
  const root = { format: 2, revision: collection.state.revision, pets: { ...collection.rawPets, [petId]: valid } }
  const committed = parseCollection(root, host.limits)
  assertPetCollectionBudget(buildCollectionSummary(committed.state), host.limits.maxSnapshotBytes)
  const serialized = JSON.stringify(root) + '\n'
  runtime.writing = true
  try {
    await host.persistCollection(serialized, committed.state)
    // Inspect the transaction after I/O, not a boolean captured before a possible detach.
    const invalidates = preparedLease === undefined
      ? runtime.pending !== undefined || runtime.state.boundSessionId !== valid.boundSessionId || runtime.state.enabled !== valid.enabled
      : preparedLease.revoked || runtime.pending !== preparedLease
    runtime.state = valid
    runtime.appearance = appearance
    replacePending(runtime)
    if (invalidates) host.invalidate(runtime)
    return host.changedPet(runtime, 'persisted')
  } finally { runtime.writing = false }
}

/** Validate a pet update and either commit directly or stage a pending appearance candidate for renderer confirmation. */
async function preparePetState(
  host: PetStoreMutationHost,
  petId: PetId,
  runtime: PetRuntime,
  current: PetState,
  next: PetState,
  signal: AbortSignal,
  origin: Pending['origin'],
  collection: PetCollectionRead,
): Promise<PetView> {
  const changing = next.appearance !== null && (
    current.appearance === null || current.appearance.id !== next.appearance.id
    || current.appearance.version !== next.appearance.version
  )
  if (!changing && next.appearance && current.appearance) next.appearance.revision = current.appearance.revision
  next.revision = current.revision + 1
  const valid = parseState(next, host.limits)
  const appearance = valid.appearance === null ? null : await host.assets.load(valid.appearance.id, valid.appearance.version)
  assertPetWriteBudget(host.candidateView(runtime, valid, appearance), valid.profile.workEnabled, host.limits.maxSnapshotBytes)
  signal.throwIfAborted()
  host.live()
  if (!changing) return commitPetState(host, petId, runtime, valid, appearance, signal, collection)
  const selection = valid.appearance
  if (appearance === null || selection === null) throw new Error('pet: changed appearance selection required')
  const requestId = randomUUID()
  assertPetViewBudget(projectPendingCandidateView({
    runtime,
    preview: appearance,
    appearanceRevision: selection.revision,
    work: host.workEntries(),
    maxSnapshotBytes: host.limits.maxSnapshotBytes,
    requestId,
  }), host.limits.maxSnapshotBytes)
  const releaseAsset = await host.assets.holdCandidate(appearance.id, appearance.version)
  if (signal.aborted || host.isClosed()) {
    releaseAsset()
    signal.throwIfAborted()
    host.live()
  }
  const pending: Pending = {
    requestId, expected: current.revision, previousGeneration: runtime.generation,
    next: { ...valid, appearance: selection },
    appearance, origin, phase: 'prepared', revoked: false, releaseAsset,
  }
  const timer = setTimeout(() => {
    if (pending.timer !== timer) return
    pending.timer = undefined
    if (host.isClosed() || runtime.pending !== pending || pending.phase === 'committing') return
    pending.revoked = true
    replacePending(runtime)
    host.invalidate(runtime)
    host.changedPet(runtime)
  }, PENDING_APPEARANCE_TIMEOUT_MS)
  timer.unref()
  pending.timer = timer
  replacePending(runtime, pending)
  host.invalidate(runtime)
  return host.changedPet(runtime)
}

/** Acquire a machine-wide automatic whisper lease under the shared pet state lock. */
export async function executeAcquireAutomaticWhisper(
  host: PetStoreMutationHost, petId: PetId, signal: AbortSignal,
): Promise<string | null> {
  return host.locked(signal, async () => {
    if (!Object.hasOwn(host.getCollection().pets, petId)) return null
    const view = host.viewFor(petId)
    const settings = automaticWhisperSettings(view.profile)
    if (!settings.enabled || !view.enabled || !view.renderer.ready || view.pendingAppearance !== null) return null
    const min = settings.minMinutes * 60_000, max = settings.maxMinutes * 60_000
    const delay = Math.floor(min + Math.random() * (max - min + 1))
    return new AutomaticWhisperLease(host.coreDb).acquire(signal, delay)
  })
}

/** Commit an automatic whisper output under both the state and lease locks. */
export async function executeCommitAutomaticWhisper(
  host: PetStoreMutationHost,
  petId: PetId,
  agent: Agent,
  requestId: string,
  message: UserMessage,
  token: symbol,
  lease: string,
  output: string,
  signal: AbortSignal,
  valid: () => boolean,
): Promise<boolean> {
  return host.locked(signal, async () => {
    if (!Object.hasOwn(host.getCollection().pets, petId) || !automaticWhisperSettings(host.viewFor(petId).profile).enabled) {
      return false
    }
    const committed = await new AutomaticWhisperLease(host.coreDb).commit(lease, signal,
      () => valid() && host.whispers.completeTransientWhisper(petId, agent, requestId, message, token, output, true))
    return committed === true
  })
}

/** Clone a template pet under the collection lock and register its new runtime. */
export async function executeAddPet(
  host: PetStoreMutationHost, templatePetId: PetId, name: string, expectedCollectionRevision: number, signal: AbortSignal,
): Promise<{ petId: PetId; collection: PetCollectionView }> {
  const templateId = parsePetId(templatePetId), validName = text(name, 64)
  return host.locked(signal, async (collection) => {
    const staged = await stageAddedPetCollection({
      collection, templateId, validName, expectedCollectionRevision,
      limits: host.limits, assets: host.assets, work: host.workEntries(),
    })
    try {
      signal.throwIfAborted(); host.live()
      await host.persistCollection(staged.serialized, staged.committed.state)
    } catch (error) { staged.runtime.playback.dispose(); throw error }
    host.runtimes.set(staged.petId, staged.runtime)
    host.viewNotifier.changedCollection()
    return { petId: staged.petId, collection: buildCollectionSummary(host.getCollection()) }
  })
}

/** Remove one pet from the collection while retaining shared appearance assets. */
export async function executeRemovePet(
  host: PetStoreMutationHost, petId: PetId, expectedCollectionRevision: number, signal: AbortSignal,
): Promise<PetCollectionView> {
  return host.withPreparedPet(petId, signal, (id, runtime) => host.locked(signal, async (collection) => {
    const staged = stageRemovedPetCollection({ collection, petId: id, expectedCollectionRevision, limits: host.limits })
    signal.throwIfAborted(); host.live()
    runtime.writing = true
    try {
      await host.persistCollection(staged.serialized, staged.committed.state)
      teardownRemovedRuntime(runtime, (rt, removal) => { host.whispers.clearWhisper(rt, removal) })
      host.runtimes.delete(id)
      host.viewNotifier.notifyRuntime(runtime.observers)
      runtime.observers.clear()
      host.viewNotifier.changedCollection()
      return buildCollectionSummary(host.getCollection())
    } finally { runtime.writing = false }
  }))
}

/** List installed custom appearance packages and whether any pet or pending hold references them. */
export async function executeListCustomAppearances(
  host: PetStoreMutationHost, signal: AbortSignal,
): Promise<PetCustomAppearance[]> {
  return host.locked(signal, async ({ state }) => {
    const installed = await host.assets.listCustom()
    return Promise.all(installed.map(async entry => ({
      ...entry,
      used: collectionReferencesAppearance(state, entry.id, entry.version) || await host.assets.isHeld(entry.id, entry.version),
    })))
  })
}

/** Delete an unreferenced custom appearance version under the collection lock. */
export async function executeRemoveCustomAppearance(
  host: PetStoreMutationHost, id: string, version: string, signal: AbortSignal,
): Promise<void> {
  const validId = text(id), validVersion = text(version)
  await host.locked(signal, async ({ state }) => {
    if (collectionReferencesAppearance(state, validId, validVersion) || await host.assets.isHeld(validId, validVersion)) {
      throw new Error('pet: appearance in use')
    }
    const installed = await host.assets.listCustom()
    if (!installed.some(entry => entry.id === validId && entry.version === validVersion)) {
      throw new Error('pet: unknown custom appearance')
    }
    await host.assets.removeCustom(validId, validVersion, signal)
  })
}

/** Record one surfaced memory digest ID with bounded 14-day/64-entry pruning. */
export async function executeRecordSurfacedDigest(
  host: PetStoreMutationHost, id: string, atMs: number, petId?: PetId,
): Promise<void> {
  if (host.isClosed()) return
  const cleanId = text(id, 256)
  if (!Number.isFinite(atMs) || atMs < 0) throw new Error('pet: invalid surfaced digest timestamp')
  await host.locked(host.sync.signal, async (collection) => {
    if (host.isClosed()) return
    const targetId = resolveOptionalRuntimePetId(host.runtimes, petId)
    if (targetId === undefined) return
    const current = collection.state.pets[targetId]
    const runtime = host.runtimes.get(targetId)
    if (current === undefined || runtime === undefined || runtime.pending !== undefined || runtime.writing) return
    const next = buildNextSurfacedDigestState(current, cleanId, atMs)
    if (next !== undefined) await commitPetState(host, targetId, runtime, next, runtime.appearance, host.sync.signal, collection)
  })
}

/** Atomically update proactive chat & desktop interaction settings under the collection lock. */
export async function executeUpdateProactiveSettings(
  host: PetStoreMutationHost, request: ProactiveSettingsPatch, signal: AbortSignal,
): Promise<PetView> {
  host.live()
  signal.throwIfAborted()
  const normalizedHotkey = validateProactiveSettingsPatch(request)
  return host.locked(signal, async (collection) => {
    const targetId = resolveCollectionTargetPetId(collection.state, request.petId)
    const current = targetId === undefined ? undefined : collection.state.pets[targetId]
    const runtime = targetId === undefined ? undefined : host.runtimes.get(targetId)
    if (targetId === undefined || current === undefined || runtime === undefined) throw new Error('pet: unknown or removed pet')
    if (runtime.pending) throw new Error('pet: pending appearance confirmation')
    const nextProfile = mergeProactiveProfile(current.profile, request, normalizedHotkey)
    return preparePetState(host, targetId, runtime, current, updateState(current, { profile: nextProfile }), signal, 'appearance', collection)
  })
}

/** Apply a revision-checked settings update to one pet, revoking pending growth candidates when disabling growth. */
export async function executeConfigureFor(
  host: PetStoreMutationHost, petId: PetId, update: PetUpdate, expectedRevision: number, signal: AbortSignal,
): Promise<PetView> {
  return host.withPreparedPet(petId, signal, (id, runtime) => {
    const pending = runtime.pending
    // 关闭成长可撤销尚未进入writer的候选，包括仍在异步验证素材的确认。
    if (pending && pending.origin === 'growth' && pending.phase === 'prepared' && pending.expected === expectedRevision
      && runtime.state.revision === expectedRevision && update.growth?.enabled === false
      && Object.keys(update).length === 1 && Object.keys(update.growth).length === 1) {
      pending.revoked = true
      replacePending(runtime)
      host.invalidate(runtime)
      host.changedPet(runtime)
    }
    return host.lockedFor(id, runtime, signal, async (current, collection) => {
      compareRevision(current, expectedRevision)
      const adjustsGrowth = runtime.pending?.origin === 'growth' && update.growth !== undefined && Object.keys(update).length === 1
      if (runtime.pending && !adjustsGrowth && !(update.enabled === false && Object.keys(update).length === 1)) {
        throw new Error('pet: pending appearance confirmation')
      }
      const stageSelected = update.growth?.currentStageId !== undefined && update.growth.currentStageId !== null
      const stageMappingChanged = update.appearance === undefined && update.growth?.stages !== undefined
      return preparePetState(
        host, id, runtime, current, updateState(current, update), signal,
        stageSelected || stageMappingChanged ? 'growth' : 'appearance', collection,
      )
    })
  })
}

/** Preview, budget-check, install, and stage a new appearance candidate for renderer decode confirmation. */
export async function executeImportAppearanceCandidate(
  host: PetStoreMutationHost,
  petId: PetId,
  expectedRevision: number,
  signal: AbortSignal,
  loadPreview: () => Promise<ValidatedAppearance> | ValidatedAppearance,
  installCandidate: () => Promise<ValidatedAppearance>,
): Promise<PetView> {
  return host.withPreparedPet(petId, signal, (id, runtime) => host.lockedFor(id, runtime, signal, async (current, collection) => {
    if (runtime.pending) throw new Error('pet: pending appearance confirmation')
    compareRevision(current, expectedRevision)
    const preview = await loadPreview()
    assertImportAppearanceCandidateBudget({
      current, runtime, preview, limits: host.limits, work: host.workEntries(),
    })
    signal.throwIfAborted()
    const candidate = await installCandidate()
    return preparePetState(
      host, id, runtime, current,
      updateState(current, { appearance: { id: candidate.id, version: candidate.version } }),
      signal, 'appearance', collection,
    )
  }))
}

/** Confirm or cancel a pending appearance candidate after verifying lease continuity. */
export async function executeConfirmAppearanceFor(
  host: PetStoreMutationHost, petId: PetId, requestId: string, success: boolean, reason: string, signal: AbortSignal,
): Promise<PetView> {
  host.live(); signal.throwIfAborted()
  if (Buffer.byteLength(reason) > 512) throw new Error('pet: confirmation reason byte limit')
  return host.withPreparedPet(petId, signal, (id, runtime) => host.lockedFor(id, runtime, signal, async (current, collection) => {
    const pending = runtime.pending
    if (!pending || pending.requestId !== requestId) throw new Error('pet: unknown pending request')
    if (!success) {
      replacePending(runtime)
      host.invalidate(runtime)
      return host.changedPet(runtime)
    }
    compareRevision(current, pending.expected)
    const generation = runtime.generation
    const checked = await host.assets.load(pending.appearance.id, pending.appearance.version)
    host.live(); signal.throwIfAborted()
    if (
      host.runtimes.get(id) !== runtime || runtime.pending !== pending
      || pending.revoked || runtime.generation !== generation || runtime.state.revision !== pending.expected
    ) {
      throw new Error('pet: revoked pending appearance lease')
    }
    // 同步租约复核至进入原子writer之间无await；writer开始后不回滚，断开仍保留新的代次/未就绪状态。
    if (pending.timer !== undefined) {
      clearTimeout(pending.timer)
      pending.timer = undefined
    }
    pending.phase = 'committing'
    try { return await commitPetState(host, id, runtime, pending.next, checked, signal, collection, pending) }
    finally {
      if (runtime.pending === pending) {
        if (wasRevoked(pending)) replacePending(runtime)
        else pending.phase = 'prepared'
      }
    }
  }))
}

/** Read one admitted appearance asset while re-verifying pet and appearance continuity across async I/O. */
export async function executeAssetFor(
  host: PetStoreMutationHost, petId: PetId, id: string, version: string, name: string, signal: AbortSignal,
): Promise<PetAsset> {
  return host.withPreparedPet(petId, signal, async (key, runtime) => {
    if (![runtime.appearance, runtime.pending?.appearance].some(row => row?.id === id && row.version === version)) {
      throw new Error('pet: asset appearance not current or pending')
    }
    const asset = await host.assets.asset(id, version, name, signal)
    signal.throwIfAborted(); host.live()
    if (host.needsPetRefresh(key)) await host.refreshFromDb(signal)
    if (host.runtimes.get(key) !== runtime) throw new Error('pet: unknown or removed pet')
    if (![runtime.appearance, runtime.pending?.appearance].some(row => row?.id === id && row.version === version)) {
      throw new Error('pet: asset appearance not current or pending')
    }
    return asset
  })
}

async function applyGrowth(
  host: PetStoreMutationHost,
  id: PetId,
  runtime: PetRuntime,
  current: PetState,
  collection: PetCollectionRead,
  targetStageId: string,
  eventId: string,
  expectedRevision: number,
  signal: AbortSignal,
): Promise<PetView> {
  const plan = buildGrowthTransitionState({
    runtime, current, targetStageId, eventId, expectedRevision, maxGrowthEvents: host.limits.maxGrowthEvents,
  })
  if (plan.duplicate) return host.runtimeView(runtime)
  return preparePetState(host, id, runtime, current, plan.next, signal, 'growth', collection)
}

/** Apply an idempotent growth stage transition for the selected pet. */
export async function executeGrowFor(
  host: PetStoreMutationHost,
  petId: PetId,
  targetStageId: string,
  eventId: string,
  expectedRevision: number,
  signal: AbortSignal,
  requireSoleLegacy = false,
): Promise<PetView> {
  host.live(); signal.throwIfAborted(); text(eventId, 256); text(targetStageId)
  const id = parsePetId(petId)
  if (requireSoleLegacy) {
    return host.locked(signal, async (collection) => {
      const current = collection.state.pets[id], runtime = host.runtimes.get(id)
      if (id !== LEGACY_PET_ID || Object.keys(collection.state.pets).length !== 1 || current === undefined || runtime === undefined) {
        throw new Error('pet: 存在多个桌宠或原桌宠已删除，请指定 pet_id')
      }
      return applyGrowth(host, id, runtime, current, collection, targetStageId, eventId, expectedRevision, signal)
    })
  }
  return host.withPreparedPet(id, signal, (resolvedId, runtime) =>
    host.lockedFor(resolvedId, runtime, signal, async (current, collection) =>
      applyGrowth(host, resolvedId, runtime, current, collection, targetStageId, eventId, expectedRevision, signal)))
}

/** Wait for a playback command to reach a terminal receipt or bounded action timeout. */
export async function executeWaitForCommand(
  host: PetStoreMutationHost, record: PlaybackRecord, signal: AbortSignal,
): Promise<PlaybackRecord> {
  if (host.needsPetRefresh(record.petId)) await host.refreshFromDb(signal)
  const runtime = host.runtime(record.petId)
  const aborted = () => {
    runtime.playback.requestCancel(record, 'tool-cancelled')
    if (!host.isDisposed() && host.runtimes.get(record.petId) === runtime) host.changedPet(runtime)
  }
  signal.addEventListener('abort', aborted, { once: true })
  try {
    if (signal.aborted) aborted()
    const result = await runtime.playback.waitFor(record, TERMINAL_PLAYBACK, host.limits.actionWaitMs)
    return result?.record ?? { ...record }
  } finally { signal.removeEventListener('abort', aborted) }
}
