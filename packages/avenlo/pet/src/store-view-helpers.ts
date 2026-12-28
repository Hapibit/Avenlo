/** View projection, staged work-view caching, budget checks, and observer fanout helpers for {@link PetStore}. */
import { parseCollection } from './collection.ts'
import type { PetCollectionRead } from './collection.ts'
import type { PetId, PetLimits, PetView, PetWhisperView } from './types.ts'
import type { PetWorkEntry } from './work.ts'
import { assertPetCollectionBudget, buildCollectionSummary } from './store-text-helpers.ts'
import { projectRuntimeView, type PetRuntime } from './store-runtime-views.ts'

const STAGED_WORK_VIEW_TTL_MS = 1_000

/** Store change notification category so stream watchers can skip unrelated in-memory ticks. */
export type PetStoreChangeKind = 'persisted' | 'runtime' | 'work' | 'whisper'

/** Read outcome for one pet's transient whisper snapshot. */
export type PetWhisperReadResult =
  | { exists: false }
  | { exists: true; value: PetWhisperView | null; pending?: boolean }

/** Parse external `pet_state` JSON, assert collection budget, and check whether `petId` diverged.
 * @param payload - Raw JSON string read from `pet_state`.
 * @param limits - Validated store size and capacity limits.
 * @param runtimes - Live in-memory pet runtimes keyed by pet identifier.
 * @param petId - Target pet identifier being checked for staleness.
 * @returns `true` when the target pet is missing or its persisted state differs from memory.
 */
export function evaluateExternalPetRefresh(
  payload: string,
  limits: PetLimits,
  runtimes: ReadonlyMap<PetId, PetRuntime>,
  petId: PetId,
): boolean {
  let collection: PetCollectionRead
  try {
    collection = parseCollection(JSON.parse(payload), limits)
  } catch (error) {
    throw new Error('pet: invalid external state', { cause: error })
  }
  assertPetCollectionBudget(buildCollectionSummary(collection.state), limits.maxSnapshotBytes)
  const runtime = runtimes.get(petId)
  const current = collection.state.pets[petId]
  return runtime === undefined
    || current === undefined
    || JSON.stringify(runtime.state) !== JSON.stringify(current)
}

/** Assemble the public whisper read result for an optional live pet runtime.
 * @param runtime - Matching pet runtime, or `undefined` if removed.
 * @param value - Active transient whisper view, or `null` when none is published.
 * @returns Existence-tagged whisper read result including `pending` when generation is in flight.
 */
export function buildPetWhisperReadResult(
  runtime: PetRuntime | undefined,
  value: PetWhisperView | null,
): PetWhisperReadResult {
  if (runtime === undefined) return { exists: false }
  const pending = value === null && runtime.whisper !== undefined && runtime.whisper.result === undefined
  return { exists: true, value, ...(pending ? { pending: true } : {}) }
}

/** Owns view projection, short-lived staged work views, and observer fanout for {@link PetStore}. */
export class PetStoreViewNotifier {
  private readonly observers = new Set<(kind: PetStoreChangeKind) => void>()
  private readonly ignoreWhisperObservers = new WeakSet<() => void>()
  private readonly stagedWorkViews = new Map<PetRuntime, { readonly atMs: number; readonly view: PetView }>()

  constructor(
    private readonly getWorkEntries: () => ReadonlyMap<string, PetWorkEntry>,
    private readonly maxSnapshotBytes: number,
  ) {}

  /** Register a store-level change observer.
   * @param listener - Callback invoked with the {@link PetStoreChangeKind} of each change.
   * @returns Unsubscribe disposer removing `listener`.
   */
  subscribeStore(listener: (kind: PetStoreChangeKind) => void): () => void {
    this.observers.add(listener)
    return () => { this.observers.delete(listener) }
  }

  /** Register a per-pet runtime observer, optionally filtering out pure whisper ticks.
   * @param runtime - Target live pet runtime.
   * @param listener - Callback invoked on pet state or shared work updates.
   * @param ignoreWhisper - When `true`, skip invoking `listener` for whisper-only updates.
   * @returns Unsubscribe disposer removing `listener`.
   */
  observeRuntime(runtime: PetRuntime, listener: () => void, ignoreWhisper = false): () => void {
    if (ignoreWhisper) this.ignoreWhisperObservers.add(listener)
    runtime.observers.add(listener)
    return () => { runtime.observers.delete(listener) }
  }

  /** Notify one pet's runtime observers while isolating callback errors.
   * @param observers - Snapshotable set of per-pet observer callbacks.
   * @param skipWhisperIgnored - When `true`, omit observers registered with `ignoreWhisper`.
   */
  notifyRuntime(observers: ReadonlySet<() => void>, skipWhisperIgnored = false): void {
    for (const observer of [...observers]) {
      if (skipWhisperIgnored && this.ignoreWhisperObservers.has(observer)) continue
      try { observer() } catch (_error) { process.emitWarning('pet: observer callback failed') }
    }
  }

  /** Notify all store-level observers with a change kind while isolating callback errors.
   * @param kind - Change category describing what updated.
   */
  notifyStore(kind: PetStoreChangeKind): void {
    for (const observer of [...this.observers]) {
      try { observer(kind) } catch (_error) { process.emitWarning('pet: observer callback failed') }
    }
  }

  /** Project the current view of a pet runtime, reusing a fresh staged work view when valid.
   * @param runtime - Target live pet runtime.
   * @returns Budget-fitted {@link PetView}.
   */
  runtimeView(runtime: PetRuntime): PetView {
    const staged = this.stagedWorkViews.get(runtime)
    if (staged !== undefined) {
      this.stagedWorkViews.delete(runtime)
      if (runtime.command === null && runtime.pending === undefined && Date.now() - staged.atMs < STAGED_WORK_VIEW_TTL_MS) {
        return staged.view
      }
    }
    return projectRuntimeView(runtime, this.getWorkEntries(), this.maxSnapshotBytes)
  }

  /** Drop any staged work view cached for one pet runtime.
   * @param runtime - Target live pet runtime whose cached view is invalidated.
   */
  clearStaged(runtime: PetRuntime): void { this.stagedWorkViews.delete(runtime) }

  /** Re-project one pet after a state change and notify its runtime and store observers.
   * @param runtime - Mutated pet runtime.
   * @param kind - Store change kind (`'runtime'` or `'persisted'`).
   * @returns Freshly projected {@link PetView}.
   */
  changedPet(runtime: PetRuntime, kind: 'runtime' | 'persisted' = 'runtime'): PetView {
    this.stagedWorkViews.delete(runtime)
    const view = this.runtimeView(runtime)
    this.notifyRuntime(runtime.observers)
    this.notifyStore(kind)
    return view
  }

  /** Stage updated work views across all runtimes and broadcast `'work'` notifications.
   * @param runtimes - All currently live pet runtimes in the store.
   */
  changedWork(runtimes: Iterable<PetRuntime>): void {
    let unavailable = false
    const now = Date.now()
    const list = [...runtimes]
    this.stagedWorkViews.clear()
    for (const runtime of list) {
      try {
        const view = this.runtimeView(runtime)
        if (runtime.command === null && runtime.pending === undefined) this.stagedWorkViews.set(runtime, { atMs: now, view })
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'pet: work view byte limit') throw error
        unavailable = true
      }
    }
    for (const runtime of list) this.notifyRuntime(runtime.observers)
    this.notifyStore('work')
    if (unavailable) process.emitWarning('pet: work view byte limit')
  }

  /** Clear staged work views and broadcast a collection-level `'persisted'` change. */
  changedCollection(): void {
    this.stagedWorkViews.clear()
    this.notifyStore('persisted')
  }

  /** Broadcast a whisper-only change to eligible pet observers and store observers.
   * @param runtime - Pet runtime whose transient whisper changed.
   */
  changedWhisper(runtime: PetRuntime): void {
    this.notifyRuntime(runtime.observers, true)
    this.notifyStore('whisper')
  }

  /** Broadcast notifications after external DB reconciliation removes or updates runtimes.
   * @param removedRuntimes - Runtimes removed during reconciliation whose observers will be cleared.
   * @param updatedRuntimes - Surviving runtimes whose state or appearance changed.
   */
  notifyReconciled(removedRuntimes: readonly PetRuntime[], updatedRuntimes: readonly PetRuntime[]): void {
    for (const runtime of removedRuntimes) {
      this.notifyRuntime(runtime.observers)
      runtime.observers.clear()
    }
    for (const runtime of updatedRuntimes) this.notifyRuntime(runtime.observers)
    this.changedCollection()
  }

  /** Clear all store-level observers and staged work views during disposal. */
  dispose(): void {
    this.stagedWorkViews.clear()
    this.observers.clear()
  }
}
