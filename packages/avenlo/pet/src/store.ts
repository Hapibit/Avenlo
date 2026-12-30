/** 唯一桌宠拥有者；`avenlo-core.sqlite` (`pet_state`) 集合持久化与候选切形各有提交时刻。 */
import { dirname, isAbsolute, join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent, UserMessage } from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ValidatedAppearance } from './appearance.ts'
import { PetAssets } from './assets.ts'
import { LEGACY_PET_ID, parseCollection, parsePetId, type PetCollectionRead, type PetCollectionState } from './collection.ts'
import { resolveLimits } from './config.ts'
import { openPetCoreDb, PetCoreDb, runSerializedForPetDb, type PetCoreDbVersionStamp } from './core-db-client.ts'
import type { AvenloCoreDbPort } from './service-contracts.ts'
import { pickDefined } from './shared.ts'
import { pruneSurfacedDigestIds, text, type PetState } from './state.ts'
import {
  executeAcquireAutomaticWhisper, executeAddPet, executeAssetFor, executeCommitAutomaticWhisper,
  executeConfigureFor, executeConfirmAppearanceFor, executeGrowFor, executeImportAppearanceCandidate,
  executeListCustomAppearances, executeRecordSurfacedDigest, executeRemoveCustomAppearance,
  executeRemovePet, executeUpdateProactiveSettings, executeWaitForCommand, type PetStoreMutationHost,
} from './store-mutations.ts'
import {
  PetRefreshController, loadOrInitializeCollectionInCoreDb, readPetStatePayload, writePetStatePayload,
} from './store-persistence.ts'
import {
  PetWorkTracker, applyExternalReconcile, applyRuntimeMoodLabel, applyStartupGreetingIfEligible,
  claimRuntimeUserInteraction, createPetRuntime, dispatchRuntimePlayback, isRuntimeUserSleeping,
  prepareExternalReconcile, projectCachedCollectionView, projectCachedDesktopInteraction,
  projectCandidateView, projectCatalogForRuntime, recordRuntimePetInteraction, replacePending,
  reportRuntimePlayback, resolveOptionalRuntimePetId, type PetRuntime,
} from './store-runtime-views.ts'
import {
  assertPetCollectionBudget, buildCollectionSummary, type PetSilentNoticeOptions, type ProactiveSettingsPatch,
} from './store-text-helpers.ts'
import {
  PetStoreViewNotifier, buildPetWhisperReadResult, evaluateExternalPetRefresh,
  type PetStoreChangeKind, type PetWhisperReadResult,
} from './store-view-helpers.ts'
import { PetChatStateTracker, PetWhisperCoordinator, type PetSilentNoticeEvent } from './store-whisper-chat.ts'
import type {
  PetAsset, PetCatalog, PetChatReplyView, PetCollectionView, PetCommandId, PetCustomAppearance,
  PetDesktopInteractionConfig, PetId, PetImportFile, PetLimits, PetUpdate, PetVibePreset, PetView,
  PetWhisperView, PlaybackOutcome, PlaybackRecord, PlaybackReport,
} from './types.ts'
import type { PetWorkState } from './work.ts'

export { extractPetChatReplyText } from './store-text-helpers.ts'
export { PET_OWNER_SESSION } from './store-whisper-chat.ts'
export type { PetStoreChangeKind } from './store-view-helpers.ts'

/** Options accepted by {@link PetStore.open}. */
export type PetStoreOpenConfig = Partial<PetLimits> & {
  autoProvisionBuiltin?: boolean
  assetsDir?: string
}

/** 一个 Host 对应一个 Store；上一有效形态只在实际解码确认后替换，并基于 `avenlo-core.sqlite` 维护集合持久化与运行态。 */
export class PetStore {
  private readonly runtimes = new Map<PetId, PetRuntime>()
  private readonly startupGreetedPets = new Set<PetId>()
  private readonly greetingCursorByPet = new Map<PetId, number>()
  private readonly whispers: PetWhisperCoordinator<PetRuntime>
  private readonly chatState: PetChatStateTracker
  private readonly workTracker: PetWorkTracker
  private readonly viewNotifier: PetStoreViewNotifier
  private readonly unsubscribeDomain: () => void
  private disposed = false
  private closing = false
  private closeTask: Promise<void> | undefined
  private readonly operations = new Set<Promise<unknown>>()
  private readonly assets: PetAssets
  private readonly sync: PetRefreshController
  private readonly mutationHost: PetStoreMutationHost
  private persistedPayload: string
  private persistedStamp: PetCoreDbVersionStamp | undefined
  /** Validated capacity and size limits for this store instance. */
  readonly limits: PetLimits

  private constructor(
    private readonly coreDb: PetCoreDb,
    private readonly ownsDb: boolean,
    assetsDir: string,
    private collection: PetCollectionState,
    limits: PetLimits,
    appearances: ReadonlyMap<PetId, ValidatedAppearance | null>,
    persistedPayload: string,
  ) {
    this.limits = limits
    this.persistedPayload = persistedPayload
    this.assets = new PetAssets(assetsDir, limits)
    const isActive = (): boolean => !this.disposed && !this.closing
    const assertLive = (): void => { this.live() }
    this.whispers = new PetWhisperCoordinator<PetRuntime>({
      isActive, assertLive,
      getRuntime: petId => this.runtime(petId),
      peekRuntime: petId => this.runtimes.get(petId),
      entries: () => this.runtimes.entries(),
      values: () => this.runtimes.values(),
      onWhisperChanged: (runtime) => { this.viewNotifier.changedWhisper(runtime) },
      scheduleDeferredRemoval: (run) => {
        const task = Promise.resolve().then(run)
        this.operations.add(task)
        void task.catch((error: unknown) => { process.emitWarning(`pet: queued whisper could not be removed: ${String(error)}`) })
          .finally(() => { this.operations.delete(task) })
      },
    })
    this.chatState = new PetChatStateTracker({ isActive, assertLive })
    this.workTracker = new PetWorkTracker({
      isActive, assertLive,
      onWorkChanged: () => { this.viewNotifier.changedWork(this.runtimes.values()) },
    })
    this.viewNotifier = new PetStoreViewNotifier(() => this.workTracker.entries(), this.limits.maxSnapshotBytes)
    this.sync = new PetRefreshController({
      isActive,
      readPayload: () => readPetStatePayload(this.coreDb),
      persistedPayload: () => this.persistedPayload,
      runRefresh: (signal, onReadPayload) => this.refreshFromDb(signal, onReadPayload),
      onFirstFailure: () => {
        for (const runtime of this.runtimes.values()) this.viewNotifier.notifyRuntime(runtime.observers)
        this.viewNotifier.notifyStore('persisted')
      },
    })
    this.mutationHost = {
      coreDb: this.coreDb, assets: this.assets, limits: this.limits, runtimes: this.runtimes,
      whispers: this.whispers, viewNotifier: this.viewNotifier, sync: this.sync,
      isClosed: () => this.disposed || this.closing,
      isDisposed: () => this.disposed,
      live: () => { this.live() },
      getCollection: () => this.collection,
      workEntries: () => this.workTracker.entries(),
      runtime: petId => this.runtime(petId),
      viewFor: petId => this.viewFor(petId),
      runtimeView: runtime => this.runtimeView(runtime),
      candidateView: (runtime, next, appearance) => this.candidateView(runtime, next, appearance),
      changedPet: (runtime, kind) => this.changedPet(runtime, kind),
      invalidate: (runtime) => { this.invalidate(runtime) },
      needsPetRefresh: petId => this.needsPetRefresh(petId),
      refreshFromDb: signal => this.refreshFromDb(signal),
      persistCollection: (serialized, state) => this.persistCollection(serialized, state),
      locked: (signal, operation) => this.locked(signal, operation),
      lockedFor: (petId, runtime, signal, operation) => this.lockedFor(petId, runtime, signal, operation),
      withPreparedPet: (petId, signal, run) => this.withPreparedPet(petId, signal, run),
    }
    this.unsubscribeDomain = this.coreDb.subscribeDomainChanged((event) => {
      if (event.domain === 'pet' && isActive()) this.sync.requestRefresh()
    })
    for (const [key, state] of Object.entries(collection.pets)) {
      const id = parsePetId(key), appearance = appearances.get(id)
      if (appearance === undefined) throw new Error('pet: missing loaded appearance')
      this.runtimes.set(id, createPetRuntime(state, appearance, this.limits))
    }
    assertPetCollectionBudget(buildCollectionSummary(collection), this.limits.maxSnapshotBytes)
    for (const runtime of this.runtimes.values()) this.runtimeView(runtime)
    this.persistedStamp = this.coreDb.captureVersionStamp()
  }

  /** Open the local pet collection inside `avenlo-core.sqlite` (`pet_state`) while preserving existing durable settings. */
  static async open(
    targetPathOrDb: string | AvenloCoreDbPort | PetCoreDb,
    config: PetStoreOpenConfig = {},
    explicitAssetsDir?: string,
  ): Promise<PetStore> {
    if (typeof targetPathOrDb === 'string' && !isAbsolute(targetPathOrDb)) {
      throw new Error('pet: absolute state path required')
    }
    const limits = resolveLimits(config)
    const ownsDb = typeof targetPathOrDb === 'string'
    const coreDb = openPetCoreDb(targetPathOrDb)
    const assetsDir = explicitAssetsDir ?? config.assetsDir ?? join(dirname(coreDb.dbPath), 'assets')
    const assets = new PetAssets(assetsDir, limits)
    const provisionAbort = new AbortController()
    try {
      const opened = await runSerializedForPetDb(coreDb.dbPath, provisionAbort.signal, async () => {
        const loaded = await loadOrInitializeCollectionInCoreDb(
          coreDb, config.autoProvisionBuiltin === true, limits, assets, provisionAbort.signal, assetsDir,
        )
        return new PetStore(coreDb, ownsDb, assetsDir, loaded.collection, limits, loaded.appearances, loaded.payloadJson)
      }, 'pet-state')
      await opened.refreshFromDb(opened.sync.signal)
      return opened
    } catch (error) {
      if (ownsDb) coreDb.close()
      throw error
    }
  }

  private live(): void { if (this.disposed || this.closing) throw new Error('pet store disposed or closing') }
  private isPersistedPayloadFresh(): boolean {
    return !this.sync.hasFailure() && this.persistedStamp !== undefined && this.coreDb.isVersionStampCurrent(this.persistedStamp)
  }
  private async refreshFromDb(signal: AbortSignal, onReadPayload?: (payload: string) => void): Promise<void> {
    await this.locked(signal, () => {}, onReadPayload)
  }
  private needsPetRefresh(petId: PetId): boolean {
    this.live()
    if (this.isPersistedPayloadFresh()) return false
    const payload = this.sync.readCurrentPayload()
    if (payload === this.persistedPayload) { this.persistedStamp = this.coreDb.captureVersionStamp(); return false }
    this.sync.requestRefresh()
    return evaluateExternalPetRefresh(payload, this.limits, this.runtimes, petId)
  }
  private requireFreshCollection(): void {
    this.live()
    if (this.isPersistedPayloadFresh()) return
    const payload = this.sync.readCurrentPayload()
    if (payload === this.persistedPayload) { this.persistedStamp = this.coreDb.captureVersionStamp(); return }
    this.sync.requestRefresh()
    throw new Error('pet: external collection state stale; refresh pending')
  }
  private runtime(petId: PetId): PetRuntime {
    this.live()
    const id = parsePetId(petId)
    if (this.needsPetRefresh(id)) throw new Error('pet: external pet state stale; refresh pending')
    const runtime = this.runtimes.get(id)
    if (runtime === undefined) throw new Error('pet: unknown or removed pet')
    return runtime
  }
  private changedPet(runtime: PetRuntime, kind: 'runtime' | 'persisted' = 'runtime'): PetView {
    return this.viewNotifier.changedPet(runtime, kind)
  }
  private runtimeView(runtime: PetRuntime): PetView { return this.viewNotifier.runtimeView(runtime) }
  private candidateView(runtime: PetRuntime, next: PetState, appearance: ValidatedAppearance | null): PetView {
    return projectCandidateView(runtime, next, appearance, this.workTracker.entries(), this.limits.maxSnapshotBytes)
  }
  private withPreparedPet<T>(petId: PetId, signal: AbortSignal, run: (id: PetId, runtime: PetRuntime) => Promise<T>): Promise<T> {
    this.live(); signal.throwIfAborted()
    const id = parsePetId(petId)
    if (this.needsPetRefresh(id)) return this.refreshFromDb(signal).then(() => run(id, this.runtime(id)))
    return run(id, this.runtime(id))
  }
  private async reconcile(collection: PetCollectionRead, payloadJson: string, signal: AbortSignal): Promise<void> {
    if (payloadJson === this.persistedPayload) {
      this.sync.clearFailure(); this.persistedStamp = this.coreDb.captureVersionStamp(); return
    }
    const changed = await prepareExternalReconcile({
      collection, currentCollectionRevision: this.collection.revision, runtimes: this.runtimes,
      limits: this.limits, assets: this.assets, work: this.workTracker.entries(), signal,
      assertLive: () => { this.live() },
    })
    this.collection = collection.state
    this.persistedPayload = payloadJson
    this.persistedStamp = this.coreDb.captureVersionStamp()
    this.sync.clearFailure()
    const { removedRuntimes, updatedRuntimes } = applyExternalReconcile({
      collection: collection.state, runtimes: this.runtimes, changed,
      clearWhisper: (runtime, removal) => { this.whispers.clearWhisper(runtime, removal) },
      invalidate: (runtime) => { this.invalidate(runtime) },
    })
    this.viewNotifier.notifyReconciled(removedRuntimes, updatedRuntimes)
  }
  private async locked<T>(
    signal: AbortSignal, operation: (collection: PetCollectionRead) => Promise<T> | T,
    onReadPayload?: (payload: string) => void,
  ): Promise<T> {
    this.live(); signal.throwIfAborted()
    const pending = runSerializedForPetDb(this.coreDb.dbPath, signal, async () => {
      this.live(); signal.throwIfAborted()
      const payload = readPetStatePayload(this.coreDb)
      if (payload === undefined) throw new Error('pet: pet_state row missing')
      onReadPayload?.(payload)
      const collection = parseCollection(JSON.parse(payload), this.limits)
      await this.reconcile(collection, payload, signal)
      return operation(collection)
    }, 'pet-state')
    this.operations.add(pending)
    try { return await pending }
    catch (error) {
      // node:timers/promises会包装原取消原因；只还原明确来自本signal的包装，不改写I/O错误。
      if (signal.aborted && error instanceof Error && error.name === 'AbortError' && error.cause === signal.reason) throw signal.reason
      throw error
    } finally { this.operations.delete(pending) }
  }
  private async lockedFor<T>(
    petId: PetId, runtime: PetRuntime, signal: AbortSignal,
    operation: (current: PetState, collection: PetCollectionRead) => Promise<T>,
  ): Promise<T> {
    return this.locked(signal, async (collection) => {
      const current = collection.state.pets[petId]
      if (current === undefined || this.runtimes.get(petId) !== runtime) throw new Error('pet: unknown or removed pet')
      return operation(current, collection)
    })
  }
  private invalidate(runtime: PetRuntime): void {
    this.viewNotifier.clearStaged(runtime)
    if (runtime.command) {
      runtime.playback.invalidate(runtime.command, 'renderer-invalidated')
      runtime.command = null
    }
    this.whispers.clearWhisper(runtime, 'deferred')
    runtime.userSleeping = false
    runtime.generation++
    runtime.ready = false
  }
  private persistCollection(serialized: string, state: PetCollectionState): Promise<void> {
    const payload = serialized.trimEnd()
    writePetStatePayload(this.coreDb, state.revision, payload, this.persistedPayload)
    this.persistedPayload = payload
    this.collection = state
    this.persistedStamp = this.coreDb.captureVersionStamp()
    this.coreDb.notifyDomainChanged('pet', { revision: state.revision })
    return Promise.resolve()
  }

  /** Follow changes to the current pet collection. */
  subscribe(listener: (kind: PetStoreChangeKind) => void): () => void {
    this.live(); return this.viewNotifier.subscribeStore(listener)
  }
  /** Subscribe to state changes for one selected pet. */
  subscribePet(petId: PetId, listener: () => void): () => void {
    return this.viewNotifier.observeRuntime(this.runtime(petId), listener)
  }
  /** Subscribe after obtaining a refreshed snapshot of the selected pet. */
  async subscribePetFresh(petId: PetId, listener: () => void, signal: AbortSignal, ignoreWhisper = false): Promise<() => void> {
    return this.locked(signal, () => {
      const runtime = this.runtimes.get(petId)
      if (runtime === undefined) throw new Error('pet: unknown or removed pet')
      return this.viewNotifier.observeRuntime(runtime, listener, ignoreWhisper)
    })
  }
  /** Read a refreshed view of the selected pet (`null` when removed). */
  async readPetView(petId: PetId, signal: AbortSignal): Promise<PetView | null> {
    signal.throwIfAborted(); this.live()
    const read = (): PetView | null => {
      const rt = this.runtimes.get(petId)
      return rt === undefined ? null : this.runtimeView(rt)
    }
    return this.isPersistedPayloadFresh() ? read() : this.locked(signal, read)
  }
  /** Retire the matching renderer lease for the selected pet. */
  async detachPetRenderer(petId: PetId, generation: number, signal: AbortSignal): Promise<PetView | null> {
    return this.locked(signal, () => Object.hasOwn(this.collection.pets, petId) ? this.rendererDetachedFor(petId, generation) : null)
  }
  /** Read the transient chatter state for the selected pet. */
  async readPetWhisper(petId: PetId, signal: AbortSignal): Promise<PetWhisperReadResult> {
    signal.throwIfAborted(); this.live()
    const read = (): PetWhisperReadResult => {
      const runtime = this.runtimes.get(petId)
      return buildPetWhisperReadResult(runtime, runtime === undefined ? null : this.whispers.runtimeWhisper(runtime))
    }
    return this.isPersistedPayloadFresh() ? read() : this.locked(signal, read)
  }
  /** 等待本Store拥有的持久操作收口；调用方先中止操作生命周期。 */
  async idle(): Promise<void> { while (this.operations.size > 0) await Promise.allSettled([...this.operations]) }
  /** 停止监听及新操作，等待已接受的持久操作收口后释放运行态；重复调用共用完成结果。 */
  async close(): Promise<void> {
    if (this.closeTask !== undefined) return this.closeTask
    this.closing = true
    this.unsubscribeDomain()
    this.sync.abort(new Error('pet store closing'))
    for (const runtime of this.runtimes.values()) {
      this.whispers.clearWhisper(runtime, 'deferred')
      if (runtime.pending?.timer !== undefined) {
        clearTimeout(runtime.pending.timer)
        runtime.pending.timer = undefined
      }
    }
    this.closeTask = (async () => { await this.idle(); this.dispose() })()
    return this.closeTask
  }

  /** Read the most recent published whisper lines across all pets (bounded to at most 6). */
  recentWhisperLines(limit = 6): readonly string[] { return this.whispers.recentWhisperLines(limit) }
  /** Read the most recent published whisper lines scoped to a single Session. */
  recentWhisperLinesFor(session: Session, limit = 6): readonly string[] { return this.whispers.recentWhisperLinesFor(session, limit) }
  /** 为一个 live 根会话登记运行期短句请求；调用方在登记成功后向同一 Agent 入队。 */
  beginWhisperFor(
    petId: PetId, agent: Agent, requestId: string, message: UserMessage, expiresAt: number, signal: AbortSignal, imageName?: string,
  ): symbol { return this.whispers.beginWhisperFor(petId, agent, requestId, message, expiresAt, signal, imageName) }
  /** 同步复核尚未入队的精确请求；不通知观察者。 */
  isWhisperPendingFor(petId: PetId, agent: Agent, requestId: string, message: UserMessage, token: symbol): boolean {
    return this.whispers.isWhisperPendingFor(petId, agent, requestId, message, token)
  }
  /** 在同机共享状态锁内校验开关并取得全局自动短句租约。 */
  async acquireAutomaticWhisper(petId: PetId, signal: AbortSignal): Promise<string | null> {
    return executeAcquireAutomaticWhisper(this.mutationHost, petId, signal)
  }
  /** 同时持有状态和租约锁，复核开关后提交到运行期视图。 */
  async commitAutomaticWhisper(
    petId: PetId, agent: Agent, requestId: string, message: UserMessage, token: symbol,
    lease: string, output: string, signal: AbortSignal, valid: () => boolean,
  ): Promise<boolean> {
    return executeCommitAutomaticWhisper(this.mutationHost, petId, agent, requestId, message, token, lease, output, signal, valid)
  }
  /** 为仍有效的请求绑定独立取消信号。 */
  attachTransientWhisper(
    petId: PetId, agent: Agent, requestId: string, message: UserMessage, token: symbol, controller: AbortController,
  ): boolean { return this.whispers.attachTransientWhisper(petId, agent, requestId, message, token, controller) }
  /** 仅向仍有效的目标宠物发布临时生成的文本。 */
  completeTransientWhisper(
    petId: PetId, agent: Agent, requestId: string, message: UserMessage, token: symbol, output: string, avoidRepeat = false,
  ): boolean { return this.whispers.completeTransientWhisper(petId, agent, requestId, message, token, output, avoidRepeat) }
  /** Supply the previous transient line to generation in the same Session. */
  previousWhisperText(petId: PetId, session: Session): string | undefined { return this.whispers.previousWhisperText(petId, session) }
  /** 移除未完成的临时请求；宠物删除和关闭后迟到结果安全丢弃。 */
  failTransientWhisper(petId: PetId, requestId: string, token: symbol): void { this.whispers.failTransientWhisper(petId, requestId, token) }
  /** Cancel the matching chatter request of the selected pet. */
  cancelWhisperFor(petId: PetId, requestId: string, token?: symbol): boolean {
    return this.whispers.cancelWhisperFor(petId, requestId, token)
  }
  /** Project a transient silent bubble onto enabled, ready pets without touching Session history or TTS. */
  pushSilentNotice(sessionId: SessionId | null, noticeText: string, ttlMs = 6_000, options?: PetSilentNoticeOptions): boolean {
    return this.whispers.pushSilentNotice(sessionId, noticeText, ttlMs, options)
  }
  /** 订阅成功投递到就绪桌宠的静默主动气泡，用于将主动搭话同步记录到短期上下文历史。 */
  subscribeSilentNotices(listener: (notice: PetSilentNoticeEvent) => void): () => void {
    return this.whispers.subscribeSilentNotices(listener)
  }
  /** Clear any active silent notice bubbles across all pets immediately (e.g., on silence or panic mute). */
  clearSilentNotices(): boolean { return this.whispers.clearSilentNotices() }
  /** Record an accepted `avenlo-pet` quick-chat input request so its turn reply can be echoed. */
  trackChatInput(sessionId: SessionId, requestId: string): void { this.chatState.trackChatInput(sessionId, requestId) }
  /** Record one Host-enqueued `avenlo-pet` message in memory for cross-plugin owner verification. */
  recordVerifiedPetMessage(sessionId: string, messageId: string, requestId: string, textValue: string): void {
    this.chatState.recordVerifiedPetMessage(sessionId, messageId, requestId, textValue)
  }
  /** Look up verified non-empty text for a Host-enqueued `avenlo-pet` message within TTL. */
  verifiedPetTextForMessage(sessionId: string, messageId: string): string | undefined {
    return this.chatState.verifiedPetTextForMessage(sessionId, messageId)
  }
  /** Verify whether `(sessionId, messageId)` matches a Host-enqueued `avenlo-pet` user message. */
  isVerifiedPetMessage(sessionId: string, messageId: string, requestId?: string): boolean {
    return this.chatState.isVerifiedPetMessage(sessionId, messageId, requestId)
  }
  /** Clear verified `avenlo-pet` records when its owning Session is disposed. */
  clearVerifiedPetSession(sessionId: string): void { this.chatState.clearVerifiedPetSession(sessionId) }
  /** Publish an ephemeral or custom concise chat reply into the active `watchChatReplies` stream. */
  publishChatReply(input: { requestId: string; sessionId?: string; turn?: number; text: string }): boolean {
    return this.chatState.publishChatReply(input)
  }
  /** Subscribe to completed quick-chat replies originating from `source.kind === 'avenlo-pet'`. */
  subscribeChatReplies(listener: (reply: PetChatReplyView) => void): () => void { return this.chatState.subscribeChatReplies(listener) }
  /** Stream completed quick-chat replies (`source.kind === 'avenlo-pet'`) until `signal` aborts. */
  watchChatReplies(signal: AbortSignal): AsyncIterable<PetChatReplyView> { return this.chatState.watchChatReplies(signal) }
  /** Observe Session lifecycle events to extract concise replies for `avenlo-pet` quick-chat turns. */
  observeChatSessionEvent(session: Session, event: SessionEvent): void { this.chatState.observeChatSessionEvent(session, event) }
  /** Generate or schedule transient chatter for the selected pet. */
  whisperFor(petId: PetId): PetWhisperView | null { return this.whispers.whisperFor(petId) }
  /** Track attachment of an Agent to the pending chatter request. */
  observeWhisperClaim(agent: Agent, message: UserMessage, turn: number): void { this.whispers.observeWhisperClaim(agent, message, turn) }
  /** Discard pending chatter associated with a rejected handoff. */
  observeWhisperDiscard(agent: Agent, message: UserMessage): void { this.whispers.observeWhisperDiscard(agent, message) }
  /** Clear chatter state owned by the disposed Agent. */
  observeWhisperAgentDisposed(agent: Agent): void { this.whispers.observeWhisperAgentDisposed(agent) }
  /** Advance the matching chatter request when a Session event arrives. */
  observeWhisperSessionEvent(session: Session, event: SessionEvent): void { this.whispers.observeWhisperSessionEvent(session, event) }

  /** Read the view addressed by the legacy single-pet entry point. */
  view(): PetView { return this.viewFor(LEGACY_PET_ID) }
  /** Read the current view of the selected pet. */
  viewFor(petId: PetId): PetView { return this.runtimeView(this.runtime(petId)) }
  /** Read a snapshot of the in-memory pet collection. */
  collectionView(): PetCollectionView { this.requireFreshCollection(); return buildCollectionSummary(this.collection) }
  /** Read a snapshot of the in-memory pet collection without synchronous disk reads. */
  cachedCollectionView(): PetCollectionView { this.live(); return projectCachedCollectionView(this.collection.revision, this.runtimes) }
  /** Read active pet's enabled state and desktop-interaction preferences from memory without disk reads. */
  cachedDesktopInteraction(): { readonly enabled: boolean; readonly config: PetDesktopInteractionConfig } | undefined {
    this.live(); return projectCachedDesktopInteraction(this.runtimes)
  }
  /** Reload the durable collection before returning its snapshot. */
  async readCollectionView(signal: AbortSignal): Promise<PetCollectionView> {
    signal.throwIfAborted(); this.live()
    if (this.isPersistedPayloadFresh()) return buildCollectionSummary(this.collection)
    if (!this.sync.hasFailure()) {
      const payload = readPetStatePayload(this.coreDb)
      if (payload === this.persistedPayload) {
        this.persistedStamp = this.coreDb.captureVersionStamp()
        return buildCollectionSummary(this.collection)
      }
    }
    return this.locked(signal, () => buildCollectionSummary(this.collection))
  }
  /** 按模板创建独立状态，引用同一已确认素材；旧成长事件与运行态不复制。 */
  async addPet(
    templatePetId: PetId, name: string, expectedCollectionRevision: number, signal: AbortSignal,
  ): Promise<{ petId: PetId; collection: PetCollectionView }> {
    return executeAddPet(this.mutationHost, templatePetId, name, expectedCollectionRevision, signal)
  }
  /** 删除集合成员但保留共享素材；至少保留一只宠物。 */
  async removePet(petId: PetId, expectedCollectionRevision: number, signal: AbortSignal): Promise<PetCollectionView> {
    return executeRemovePet(this.mutationHost, petId, expectedCollectionRevision, signal)
  }
  /** 读取自定义形象和当前占用状态，处理删除时还会重查引用。 */
  async listCustomAppearances(signal: AbortSignal): Promise<PetCustomAppearance[]> {
    return executeListCustomAppearances(this.mutationHost, signal)
  }
  /** 删除确实未被任何宠物、成长阶段或同机候选引用的指定自定义版本。 */
  async removeCustomAppearance(id: string, version: string, signal: AbortSignal): Promise<void> {
    await executeRemoveCustomAppearance(this.mutationHost, id, version, signal)
  }
  /** Consume a live renderer gesture once, or a completed owner-requested feeding playback. */
  claimUserInteraction(
    petId: PetId, generation: number,
    token: { sleepOrdinal: number } | { gestureOrdinal: number } | { feedingPlayback: string },
  ): boolean { return claimRuntimeUserInteraction(this.runtime(petId), generation, token) }
  /** Read pruned `digest.id -> surfacedAtMs` cooldown timestamps persisted for the active or selected pet. */
  readSurfacedDigestIds(petId?: PetId, nowMs = Date.now()): Record<string, number> {
    if (this.disposed || this.closing) return {}
    const targetId = resolveOptionalRuntimePetId(this.runtimes, petId)
    const runtime = targetId === undefined ? undefined : this.runtimes.get(targetId)
    return runtime === undefined ? {} : (pruneSurfacedDigestIds(runtime.state.surfacedDigestIds, nowMs) ?? {})
  }
  /** Persist one newly surfaced global memory digest identifier with bounded pruning (`<= 64`, `<= 14d`). */
  async recordSurfacedDigest(id: string, atMs: number, petId?: PetId): Promise<void> {
    await executeRecordSurfacedDigest(this.mutationHost, id, atMs, petId)
  }
  /** Apply or clear a transient companion mood label for the selected pet without mutating durable persona files. */
  applyMoodLabel(petId: PetId | string | undefined, moodLabel: string | undefined): string | undefined {
    return this.disposed || this.closing ? undefined : applyRuntimeMoodLabel(this.runtimes, petId, moodLabel)
  }
  /** Check whether the user explicitly put the selected pet to sleep during the current session. */
  isUserSleeping(petId?: PetId | string): boolean {
    return !this.disposed && !this.closing && isRuntimeUserSleeping(this.runtimes, petId)
  }
  /** Record a tactile gesture, hydration/feeding treat, or explicit sleep/wake transition in runtime memory. */
  recordPetInteraction(
    petId: PetId | string | undefined,
    action: 'sleep' | 'wake' | 'feed' | 'drink' | 'petting' | 'poke' | 'tickle' | 'soothe',
  ): boolean { return !this.disposed && !this.closing && recordRuntimePetInteraction(this.runtimes, petId, action) }
  /** Persist a new `PetVibePreset` on the selected pet's `avenlo-core.sqlite` `pet_state` without touching companion persona. */
  async setVibePreset(petId: PetId | string | undefined, vibePreset: PetVibePreset, signal: AbortSignal): Promise<PetView> {
    return this.updateProactiveSettings({ ...pickDefined({ petId }), vibePreset }, signal)
  }
  /** Atomically update proactive chat & L0 ambient sight settings in `avenlo-core.sqlite` `pet_state` under lock without CAS races. */
  async updateProactiveSettings(request: ProactiveSettingsPatch, signal: AbortSignal): Promise<PetView> {
    return executeUpdateProactiveSettings(this.mutationHost, request, signal)
  }
  /** Change settings through the legacy single-pet entry point. */
  async configure(update: PetUpdate, expectedRevision: number, signal: AbortSignal): Promise<PetView> {
    return this.configureFor(LEGACY_PET_ID, update, expectedRevision, signal)
  }
  /** Apply a revision-checked settings change to one pet. */
  async configureFor(petId: PetId, update: PetUpdate, expectedRevision: number, signal: AbortSignal): Promise<PetView> {
    return executeConfigureFor(this.mutationHost, petId, update, expectedRevision, signal)
  }
  /** Prepare an imported appearance through the single-pet entry point. */
  async importAppearance(manifestJson: string, files: PetImportFile[], expectedRevision: number, signal: AbortSignal): Promise<PetView> {
    return this.importAppearanceFor(LEGACY_PET_ID, manifestJson, files, expectedRevision, signal)
  }
  /** Prepare a validated custom appearance candidate for the selected pet. */
  async importAppearanceFor(
    petId: PetId, manifestJson: string, files: PetImportFile[], expectedRevision: number, signal: AbortSignal,
  ): Promise<PetView> {
    return executeImportAppearanceCandidate(
      this.mutationHost, petId, expectedRevision, signal,
      () => this.assets.preview(manifestJson, files), () => this.assets.install(manifestJson, files, signal),
    )
  }
  /** 用户主动选择随包提供的固定原版素材；仍需 renderer 确认后生效。 */
  async importBuiltinPetAppearance(petId: PetId, expectedRevision: number, signal: AbortSignal): Promise<PetView> {
    return executeImportAppearanceCandidate(
      this.mutationHost, petId, expectedRevision, signal,
      () => this.assets.previewBuiltin(), () => this.assets.installBuiltin(signal),
    )
  }
  /** Resolve a prepared appearance through the single-pet entry point. */
  async confirmAppearance(requestId: string, success: boolean, reason: string, signal: AbortSignal): Promise<PetView> {
    return this.confirmAppearanceFor(LEGACY_PET_ID, requestId, success, reason, signal)
  }
  /** Confirm or cancel the matching appearance candidate. */
  async confirmAppearanceFor(petId: PetId, requestId: string, success: boolean, reason: string, signal: AbortSignal): Promise<PetView> {
    return executeConfirmAppearanceFor(this.mutationHost, petId, requestId, success, reason, signal)
  }
  /** Read an action asset through the single-pet entry point. */
  async asset(id: string, version: string, name: string, signal: AbortSignal): Promise<PetAsset> {
    return this.assetFor(LEGACY_PET_ID, id, version, name, signal)
  }
  /** Read the requested action asset for the selected pet and appearance. */
  async assetFor(petId: PetId, id: string, version: string, name: string, signal: AbortSignal): Promise<PetAsset> {
    return executeAssetFor(this.mutationHost, petId, id, version, name, signal)
  }
  /** Apply a growth event through the single-pet entry point. */
  async grow(session: SessionId, targetStageId: string, eventId: string, expectedRevision: number, signal: AbortSignal): Promise<PetView> {
    return this.growFor(LEGACY_PET_ID, session, targetStageId, eventId, expectedRevision, signal)
  }
  /** Prepare a growth stage transition for the selected pet. */
  async growFor(
    petId: PetId, _session: SessionId, targetStageId: string, eventId: string,
    expectedRevision: number, signal: AbortSignal, requireSoleLegacy = false,
  ): Promise<PetView> {
    return executeGrowFor(this.mutationHost, petId, targetStageId, eventId, expectedRevision, signal, requireSoleLegacy)
  }
  /** Update the desktop pet work-state display. */
  setWork(sessionId: string, state: PetWorkState | null, task?: string | null, title?: string | null): void {
    this.workTracker.setWork(sessionId, state, task, title)
  }
  /** Record the work task feeding desktop pet status arbitration. */
  setWorkTask(sessionId: string, task: string | null): void { this.workTracker.setWorkTask(sessionId, task) }
  /** Clear any cached work-state arbitration entry when a root Session is disposed. */
  clearWork(sessionId: string): boolean { return this.workTracker.clearWork(sessionId) }
  /** Read the appearance action catalog through the single-pet entry point. */
  catalog(id: string, version: string): PetCatalog { return this.catalogFor(LEGACY_PET_ID, id, version) }
  /** Read the action catalog for the selected pet and appearance. */
  catalogFor(petId: PetId, id: string, version: string): PetCatalog { return projectCatalogForRuntime(this.runtime(petId), id, version) }
  /** Record renderer readiness through the single-pet entry point. */
  rendererReady(
    session: SessionId | null, generation: number,
    greetingOptions?: { silent?: boolean; moodLabel?: string; now?: Date; random?: () => number },
  ): PetView { return this.rendererReadyFor(LEGACY_PET_ID, session, generation, greetingOptions) }
  /** Record readiness for the matching renderer generation. */
  rendererReadyFor(
    petId: PetId, session: SessionId | null, generation: number,
    greetingOptions?: { silent?: boolean; moodLabel?: string; now?: Date; random?: () => number },
  ): PetView {
    const id = parsePetId(petId), runtime = this.runtime(id)
    // 会话归属只影响输入路由；渲染载体就绪不再依赖任何持久绑定。
    if (session !== null) text(session, 128)
    if (generation !== runtime.generation || runtime.pending) throw new Error('pet: stale renderer generation or pending appearance')
    if (!runtime.appearance) throw new Error('pet: no confirmed appearance')
    runtime.ready = true
    return applyStartupGreetingIfEligible({
      view: this.changedPet(runtime), petId: id, runtime,
      startupGreetedPets: this.startupGreetedPets, greetingCursorByPet: this.greetingCursorByPet,
      ...pickDefined({ greetingOptions }),
    })
  }
  /** Retire a renderer through the single-pet entry point. */
  rendererDetached(generation: number): PetView { return this.rendererDetachedFor(LEGACY_PET_ID, generation) }
  /** Retire the selected renderer generation and its receipts. */
  rendererDetachedFor(petId: PetId, generation: number): PetView {
    const runtime = this.runtime(petId)
    const matchesPendingPrevious = runtime.pending !== undefined && runtime.pending.previousGeneration === generation
    if (generation === runtime.generation || matchesPendingPrevious) {
      // writer已开始的事务仍拥有准入门；撤销公开候选也不能让旧形态在提交期间重新ready/play。
      if (runtime.pending?.phase === 'committing') runtime.pending.revoked = true
      else replacePending(runtime)
      this.invalidate(runtime)
      return this.changedPet(runtime)
    }
    return this.runtimeView(runtime)
  }
  /** Request an action through the single-pet playback entry point. */
  play(session: SessionId, name: string, appearanceRevision: number, commandId: PetCommandId): PlaybackRecord {
    return this.playFor(LEGACY_PET_ID, session, name, appearanceRevision, commandId)
  }
  /** Dispatch an action to the selected pet renderer. */
  playFor(petId: PetId, session: SessionId, name: string, appearanceRevision: number, commandId: PetCommandId): PlaybackRecord {
    const id = parsePetId(petId), runtime = this.runtime(id)
    const record = dispatchRuntimePlayback({
      runtime, petId: id, session, name, appearanceRevision, commandId,
      work: this.workTracker.entries(), maxSnapshotBytes: this.limits.maxSnapshotBytes,
    })
    this.changedPet(runtime)
    return record
  }
  /** Stop playback through the single-pet entry point. */
  stop(): PlaybackRecord | null { return this.stopFor(LEGACY_PET_ID) }
  /** Stop the current action of the selected pet. */
  stopFor(petId: PetId): PlaybackRecord | null {
    const runtime = this.runtime(petId)
    if (runtime.command) runtime.playback.requestCancel(runtime.command, 'user-stop')
    return this.changedPet(runtime).command
  }
  /** Record a playback receipt through the single-pet entry point. */
  report(receipt: PlaybackReport): PlaybackOutcome { return this.reportFor(LEGACY_PET_ID, receipt) }
  /** Record a playback receipt for the selected pet and renderer generation. */
  reportFor(petId: PetId, receipt: PlaybackReport): PlaybackOutcome {
    const id = parsePetId(petId), runtime = this.runtime(id)
    const result = reportRuntimePlayback(runtime, id, receipt)
    if (result === 'ok') this.changedPet(runtime)
    return result
  }
  /** Wait for the matching desktop action receipt. */
  async waitForCommand(record: PlaybackRecord, signal: AbortSignal): Promise<PlaybackRecord> {
    return executeWaitForCommand(this.mutationHost, record, signal)
  }
  /** 收回等待与内存，不伪造物理停止或提交候选形态。 */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.workTracker.dispose()
    this.unsubscribeDomain()
    this.sync.abort(new Error('pet store disposed'))
    for (const runtime of this.runtimes.values()) {
      this.whispers.clearWhisper(runtime, 'deferred')
      replacePending(runtime)
      runtime.playback.dispose()
      runtime.observers.clear()
    }
    this.runtimes.clear()
    this.viewNotifier.dispose()
    this.whispers.dispose()
    this.chatState.dispose()
    if (this.ownsDb) this.coreDb.close()
  }
}
