/** 唯一桌宠拥有者；format2集合与候选切形各有提交时刻。 */
import { randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type { Session, SessionEvent, UserMessage } from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { PetAssets } from './assets.ts'
import { resolveLimits } from './config.ts'
import { pickDefined } from './shared.ts'
import { reportPetUnexpectedFallback } from './ephemeral-chat.ts'
import {
  automaticWhisperSettings,
  parseState,
  pruneSurfacedDigestIds,
  text,
  updateState,
} from './state.ts'
import { AutomaticWhisperLease } from './automatic-whisper-lease.ts'
import type { PetState } from './state.ts'
import { LEGACY_PET_ID, parseCollection, parsePetId } from './collection.ts'
import type { PetCollectionRead, PetCollectionState } from './collection.ts'
import type { ValidatedAppearance } from './appearance.ts'
import type {
  PetAsset, PetCatalog, PetChatReplyView, PetCollectionView, PetCommandId,
  PetCustomAppearance, PetDesktopInteractionConfig, PetId, PetImportFile, PetLimits,
  PetUpdate, PetVibePreset, PetView, PetWhisperView, PlaybackOutcome, PlaybackRecord, PlaybackReport,
} from './types.ts'
import {
  assertPetCollectionBudget,
  assertPetViewBudget,
  assertPetWriteBudget,
  buildCollectionSummary,
  mergeProactiveProfile,
  validateProactiveSettingsPatch,
  type PetSilentNoticeOptions,
  type ProactiveSettingsPatch,
} from './store-text-helpers.ts'
import {
  PetChatStateTracker,
  PetWhisperCoordinator,
  type PetSilentNoticeEvent,
} from './store-whisper-chat.ts'
import {
  PetFileWatcher,
  PetWorkTracker,
  applyExternalReconcile,
  applyRuntimeMoodLabel,
  applyStartupGreetingIfEligible,
  assertImportAppearanceCandidateBudget,
  buildGrowthTransitionState,
  buildNextSurfacedDigestState,
  claimRuntimeUserInteraction,
  collectionReferencesAppearance,
  createPetRuntime,
  dispatchRuntimePlayback,
  isRuntimeUserSleeping,
  isTransientReadError,
  loadOrInitializeCollectionOnDisk,
  prepareExternalReconcile,
  projectCachedCollectionView,
  projectCachedDesktopInteraction,
  projectCandidateView,
  projectPendingCandidateView,
  projectCatalogForRuntime,
  projectRuntimeView,
  readStateBytesWithRetry,
  recordRuntimePetInteraction,
  replacePending,
  reportRuntimePlayback,
  resolveCollectionTargetPetId,
  resolveOptionalRuntimePetId,
  stageAddedPetCollection,
  stageRemovedPetCollection,
  teardownRemovedRuntime,
  type Pending,
  type PetRuntime,
} from './store-runtime-views.ts'
import type { PetWorkState } from './work.ts'

export { extractPetChatReplyText } from './store-text-helpers.ts'
export { PET_OWNER_SESSION } from './store-whisper-chat.ts'

const PET_WRITER_WAIT_MS = 10_000
const terminal = ['ended', 'failed', 'cancelled'] as const

/** 一个 Host 对应一个 Store；上一有效形态只在实际解码确认后替换，并维护桌宠运行时状态、动作队列与持久化存储。 */
export class PetStore {
  private readonly runtimes = new Map<PetId, PetRuntime>()
  private readonly startupGreetedPets = new Set<PetId>()
  private readonly greetingCursorByPet = new Map<PetId, number>()
  private readonly whispers: PetWhisperCoordinator<PetRuntime>
  private readonly chatState: PetChatStateTracker
  private readonly workTracker: PetWorkTracker
  private readonly fileWatcher: PetFileWatcher
  private disposed = false
  private closing = false
  private closeTask: Promise<void> | undefined
  private readonly observers = new Set<() => void>()
  private readonly operations = new Set<Promise<unknown>>()
  private readonly assets: PetAssets
  private readonly syncAbort = new AbortController()
  private refreshTask: Promise<void> | undefined
  private refreshAgain = false
  private refreshFailure: Error | undefined
  private persistedBytes: Buffer
  private persistedStat: { readonly mtimeMs: number; readonly size: number } | undefined
  /** Validated capacity and size limits for this store instance. */
  readonly limits: PetLimits

  private constructor(
    private readonly path: string, private collection: PetCollectionState, limits: PetLimits,
    appearances: ReadonlyMap<PetId, ValidatedAppearance | null>, persistedBytes: Buffer,
  ) {
    this.limits = limits
    this.persistedBytes = Buffer.from(persistedBytes)
    this.assets = new PetAssets(join(dirname(path), 'assets'), limits)
    const isActive = (): boolean => !this.disposed && !this.closing
    const assertLive = (): void => { this.live() }
    this.whispers = new PetWhisperCoordinator<PetRuntime>({
      isActive,
      assertLive,
      getRuntime: petId => this.runtime(petId),
      peekRuntime: petId => this.runtimes.get(petId),
      entries: () => this.runtimes.entries(),
      values: () => this.runtimes.values(),
      onWhisperChanged: (runtime) => { this.changedWhisper(runtime) },
      scheduleDeferredRemoval: (run) => {
        const task = Promise.resolve().then(run)
        this.operations.add(task)
        void task.catch((error: unknown) => { process.emitWarning(`pet: queued whisper could not be removed: ${String(error)}`) })
          .finally(() => { this.operations.delete(task) })
      },
    })
    this.chatState = new PetChatStateTracker({ isActive, assertLive })
    this.workTracker = new PetWorkTracker({
      isActive,
      assertLive,
      onWorkChanged: () => { this.changedWork() },
    })
    this.fileWatcher = new PetFileWatcher(path, isActive, () => { this.requestRefresh() })
    for (const [key, state] of Object.entries(collection.pets)) {
      const id = parsePetId(key), appearance = appearances.get(id)
      if (appearance === undefined) throw new Error('pet: missing loaded appearance')
      this.runtimes.set(id, createPetRuntime(state, appearance, this.limits))
    }
    this.assertCollectionBudget(collection)
    for (const runtime of this.runtimes.values()) this.assertBudget(this.runtimeView(runtime))
  }

  /**
   * Open the local pet collection while preserving existing durable settings.
   * @param path 产品拥有者的绝对pet.json路径。
   * @param config 有界预算与可选首次大肥鱼预置开关。
   * @returns 已验证的设定；损坏明确失败而不覆盖。
   */
  static async open(path: string, config: Partial<PetLimits> & { autoProvisionBuiltin?: boolean } = {}): Promise<PetStore> {
    if (!isAbsolute(path)) throw new Error('pet: absolute state path required')
    const limits = resolveLimits(config)
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    const assets = new PetAssets(join(dirname(path), 'assets'), limits)
    const provisionAbort = new AbortController()
    const opened = await withFileLock(path, async () => {
      const loaded = await loadOrInitializeCollectionOnDisk(
        path,
        config.autoProvisionBuiltin === true,
        limits,
        assets,
        provisionAbort.signal,
      )
      const store = new PetStore(path, loaded.collection, limits, loaded.appearances, loaded.bytes)
      await loaded.commitDisk()
      return store
    }, { waitMs: PET_WRITER_WAIT_MS })
    try {
      opened.fileWatcher.start()
      await opened.refreshFromDisk(opened.syncAbort.signal)
      return opened
    } catch (error) { await opened.close(); throw error }
  }

  private live(): void { if (this.disposed || this.closing) throw new Error('pet store disposed or closing') }
  private notify(observers: ReadonlySet<() => void>): void {
    for (const observer of [...observers]) {
      try { observer() }
      catch (_error) { process.emitWarning('pet: observer callback failed') }
    }
  }
  private markRefreshFailure(error: unknown): void {
    const firstFailure = this.refreshFailure === undefined
    this.persistedStat = undefined
    this.refreshFailure = new Error('pet: external synchronization failed', { cause: error })
    if (!firstFailure) return
    for (const runtime of this.runtimes.values()) this.notify(runtime.observers)
    this.notify(this.observers)
  }
  private recordPersistedStat(expectedBytes: Buffer = this.persistedBytes): void {
    if (this.refreshFailure !== undefined) {
      this.persistedStat = undefined
      return
    }
    try {
      const info = statSync(this.path)
      if (info.size === expectedBytes.length) {
        this.persistedStat = { mtimeMs: info.mtimeMs, size: info.size }
        return
      }
    } catch (error: unknown) {
      // Fall back to uncached disk read on next check when stat fails.
      reportPetUnexpectedFallback('store-record-stat', error, new Set(['ENOENT', 'ENOTDIR']))
    }
    this.persistedStat = undefined
  }
  private hasMatchingPersistedStat(): boolean {
    if (this.refreshFailure !== undefined || this.persistedStat === undefined) return false
    try {
      const info = statSync(this.path)
      if (info.mtimeMs === this.persistedStat.mtimeMs && info.size === this.persistedStat.size) {
        return true
      }
    } catch (error: unknown) {
      // Clear cached stat so caller proceeds with synchronous disk read / recovery.
      reportPetUnexpectedFallback('store-match-stat', error, new Set(['ENOENT', 'ENOTDIR']))
    }
    this.persistedStat = undefined
    return false
  }
  private requestRefresh(): void {
    if (this.disposed || this.closing) return
    if (this.refreshTask !== undefined) { this.refreshAgain = true; return }
    const task = this.refreshFromDisk(this.syncAbort.signal)
    this.refreshTask = task
    void task.catch((error: unknown) => { if (!this.disposed && !this.closing) this.markRefreshFailure(error) }).finally(() => {
      if (this.refreshTask === task) this.refreshTask = undefined
      if (this.refreshAgain && !this.disposed && !this.closing) { this.refreshAgain = false; this.requestRefresh() }
    })
  }
  private async refreshFromDisk(signal: AbortSignal): Promise<void> {
    await this.locked(signal, async () => {})
  }
  private currentBytes(): Buffer {
    if (this.refreshFailure !== undefined) {
      if (this.refreshTask === undefined) this.requestRefresh()
      throw this.refreshFailure
    }
    try { return readFileSync(this.path) }
    catch (error) {
      if (this.refreshTask === undefined) this.requestRefresh()
      throw new Error('pet: external state unavailable; refresh required', { cause: error })
    }
  }
  private needsPetRefresh(petId: PetId): boolean {
    this.live()
    if (this.hasMatchingPersistedStat()) return false
    const bytes = this.currentBytes()
    if (bytes.equals(this.persistedBytes)) {
      this.recordPersistedStat()
      return false
    }
    this.persistedStat = undefined
    this.requestRefresh()
    let collection: PetCollectionRead
    try { collection = parseCollection(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)), this.limits) }
    catch (error) { throw new Error('pet: invalid external state', { cause: error }) }
    this.assertCollectionBudget(collection.state)
    const runtime = this.runtimes.get(petId), current = collection.state.pets[petId]
    return runtime === undefined || current === undefined || JSON.stringify(runtime.state) !== JSON.stringify(current)
  }
  private requireFreshCollection(): void {
    this.live()
    if (this.hasMatchingPersistedStat()) return
    const bytes = this.currentBytes()
    if (!bytes.equals(this.persistedBytes)) {
      this.persistedStat = undefined
      this.requestRefresh()
      throw new Error('pet: external collection state stale; refresh pending')
    }
    this.recordPersistedStat()
  }
  private runtime(petId: PetId): PetRuntime {
    this.live()
    const id = parsePetId(petId)
    if (this.needsPetRefresh(id)) throw new Error('pet: external pet state stale; refresh pending')
    const runtime = this.runtimes.get(id)
    if (runtime === undefined) throw new Error('pet: unknown or removed pet')
    return runtime
  }

  /**
   * Follow changes to the current pet collection.
   * @param listener 本Store变化通知。
   * @returns 退订函数。
   */
  subscribe(listener: () => void): () => void {
    this.live()
    this.observers.add(listener)
    return () => { this.observers.delete(listener) }
  }
  /**
   * Subscribe to state changes for one selected pet.
   * @param petId 订阅的宠物。
   * @param listener 此宠或其共享工作状态变化通知。
   * @returns 退订函数。
   */
  subscribePet(petId: PetId, listener: () => void): () => void {
    return this.observePet(this.runtime(petId), listener)
  }
  private observePet(runtime: PetRuntime, listener: () => void): () => void {
    runtime.observers.add(listener)
    return () => { runtime.observers.delete(listener) }
  }
  /**
   * Subscribe after obtaining a refreshed snapshot of the selected pet.
   * @param petId 目标宠物。
   * @param listener 状态变化通知。
   * @param signal 取消信号。
   * @returns 已同步宠物的退订函数。
   */
  async subscribePetFresh(petId: PetId, listener: () => void, signal: AbortSignal): Promise<() => void> {
    return this.locked(signal, () => {
      const runtime = this.runtimes.get(petId)
      if (runtime === undefined) throw new Error('pet: unknown or removed pet')
      return this.observePet(runtime, listener)
    })
  }
  /**
   * Read a refreshed view of the selected pet.
   * @param petId 目标宠物。
   * @param signal 取消信号。
   * @returns 同步后的视图，已删除时返回 null。
   */
  async readPetView(petId: PetId, signal: AbortSignal): Promise<PetView | null> {
    return this.locked(signal, () => {
      const runtime = this.runtimes.get(petId)
      return runtime === undefined ? null : this.runtimeView(runtime)
    })
  }
  /**
   * Retire the matching renderer lease for the selected pet.
   * @param petId 目标宠物。
   * @param generation 窗口代次。
   * @param signal 取消信号。
   * @returns 同步后的视图，已删除时返回 null。
   */
  async detachPetRenderer(petId: PetId, generation: number, signal: AbortSignal): Promise<PetView | null> {
    return this.locked(signal, () => Object.hasOwn(this.collection.pets, petId) ? this.rendererDetachedFor(petId, generation) : null)
  }
  /**
   * Read the transient chatter state for the selected pet.
   * @param petId 目标宠物。
   * @param signal 取消信号。
   * @returns 宠物存在状态及同步后的短句。
   */
  async readPetWhisper(petId: PetId, signal: AbortSignal): Promise<{ exists: false } | { exists: true; value: PetWhisperView | null }> {
    return this.locked(signal, () => {
      const runtime = this.runtimes.get(petId)
      return runtime === undefined ? { exists: false } : { exists: true, value: this.whispers.runtimeWhisper(runtime) }
    })
  }
  /** 等待本Store拥有的持久操作收口；调用方先中止操作生命周期。 */
  async idle(): Promise<void> { while (this.operations.size > 0) await Promise.allSettled([...this.operations]) }
  /** 停止监听及新操作，等待已接受的持久操作收口后释放运行态；重复调用共用完成结果。 */
  async close(): Promise<void> {
    if (this.closeTask !== undefined) return this.closeTask
    this.closing = true
    this.fileWatcher.stop()
    this.syncAbort.abort(new Error('pet store closing'))
    for (const runtime of this.runtimes.values()) this.whispers.clearWhisper(runtime, 'deferred')
    this.closeTask = (async () => { await this.idle(); this.dispose() })()
    return this.closeTask
  }
  private changedPet(runtime: PetRuntime): void {
    this.assertBudget(this.runtimeView(runtime))
    this.notify(runtime.observers)
    this.notify(this.observers)
  }
  private changedWork(): void {
    let unavailable = false
    for (const runtime of this.runtimes.values()) {
      try { this.runtimeView(runtime) }
      catch (error) {
        if (!(error instanceof Error) || error.message !== 'pet: work view byte limit') throw error
        unavailable = true
      }
    }
    for (const runtime of this.runtimes.values()) this.notify(runtime.observers)
    this.notify(this.observers)
    if (unavailable) process.emitWarning('pet: work view byte limit')
  }
  private changedCollection(): void { this.notify(this.observers) }
  private changedWhisper(runtime: PetRuntime): void {
    this.notify(runtime.observers)
    this.notify(this.observers)
  }

  /**
   * Read the most recent published whisper lines across all pets (bounded to at most 6).
   * @param limit - Maximum number of entries to return.
   * @returns Read-only slice of recent whisper lines.
   */
  recentWhisperLines(limit = 6): readonly string[] {
    return this.whispers.recentWhisperLines(limit)
  }
  /**
   * Read the most recent published whisper lines scoped to a single Session.
   * @param session - Target Session whose history isolates prompt context.
   * @param limit - Maximum number of entries to return.
   * @returns Read-only slice of recent whisper lines from that Session.
   */
  recentWhisperLinesFor(session: Session, limit = 6): readonly string[] {
    return this.whispers.recentWhisperLinesFor(session, limit)
  }
  /**
   * 为一个 live 根会话登记运行期请求；调用方在登记成功后向同一 Agent 入队。
   * @param petId 目标宠物。
   * @param agent 确切根 Agent。
   * @param requestId 请求身份。
   * @param message 待入队的原始非真人消息。
   * @param expiresAt 最迟可发布时间。
   * @param signal 准入取消。
   * @param imageName 可选配图名称（需位于 `MEME_DESCRIPTIONS` 白名单内）。
   * @returns 仅进程内有效的本次登记身份。
   */
  beginWhisperFor(
    petId: PetId, agent: Agent, requestId: string, message: UserMessage, expiresAt: number, signal: AbortSignal, imageName?: string,
  ): symbol {
    return this.whispers.beginWhisperFor(petId, agent, requestId, message, expiresAt, signal, imageName)
  }
  /**
   * 同步复核尚未入队的精确请求；不通知观察者。
   * @param petId 目标宠物。
   * @param agent Live Agent associated with the current Session.
   * @param requestId Identifier connecting this request to its response or prepared candidate.
   * @param message Message to inspect or route to the owning surface.
   * @param token Token identifying the current owner or pending operation.
   * @returns 请求仍可向该 Agent 入队。
   */
  isWhisperPendingFor(petId: PetId, agent: Agent, requestId: string, message: UserMessage, token: symbol): boolean {
    return this.whispers.isWhisperPendingFor(petId, agent, requestId, message, token)
  }
  /**
   * 在同机共享状态锁内校验开关并取得全局自动短句租约。
   * @param petId Identifier of the pet addressed by the operation.
   * @param signal Cancellation signal for the owning request or subscription.
   * @returns The lease token, or `null` when the automatic whisper cannot be claimed.
   */
  async acquireAutomaticWhisper(petId: PetId, signal: AbortSignal): Promise<string | null> {
    return this.locked(signal, async () => {
      if (!Object.hasOwn(this.collection.pets, petId)) return null
      const view = this.viewFor(petId)
      const settings = automaticWhisperSettings(view.profile)
      if (!settings.enabled || !view.enabled || !view.renderer.ready || view.pendingAppearance !== null) return null
      const min = settings.minMinutes * 60_000, max = settings.maxMinutes * 60_000
      const delay = Math.floor(min + Math.random() * (max - min + 1))
      return new AutomaticWhisperLease(`${this.path}.automatic-whisper-lease`).acquire(signal, delay)
    })
  }
  /**
   * 同时持有状态和租约锁，复核开关后提交到运行期视图。
   * @param petId Identifier of the pet addressed by the operation.
   * @param agent Live Agent associated with the current Session.
   * @param requestId Identifier connecting this request to its response or prepared candidate.
   * @param message Message to inspect or route to the owning surface.
   * @param token Token identifying the current owner or pending operation.
   * @param lease Proof of ownership for the pending delivery or update.
   * @param output Validated result reported by the provider.
   * @param signal Cancellation signal for the owning request or subscription.
   * @param valid Check that the selected target is still owned by this request.
   * @returns Whether the current automatic whisper lease was committed.
   */
  async commitAutomaticWhisper(
    petId: PetId, agent: Agent, requestId: string, message: UserMessage, token: symbol,
    lease: string, output: string, signal: AbortSignal, valid: () => boolean,
  ): Promise<boolean> {
    return this.locked(signal, async () => {
      if (!Object.hasOwn(this.collection.pets, petId) || !automaticWhisperSettings(this.viewFor(petId).profile).enabled) return false
      const committed = await new AutomaticWhisperLease(`${this.path}.automatic-whisper-lease`).commit(lease, signal,
        () => valid() && this.completeTransientWhisper(petId, agent, requestId, message, token, output, true))
      return committed === true
    })
  }
  /**
   * 为仍有效的请求绑定独立取消信号。
   * @param petId Identifier of the pet addressed by the operation.
   * @param agent Live Agent associated with the current Session.
   * @param requestId Identifier connecting this request to its response or prepared candidate.
   * @param message Message to inspect or route to the owning surface.
   * @param token Token identifying the current owner or pending operation.
   * @param controller Controller owning the current asynchronous operation.
   * @returns Whether the request is still current and accepted the transient text.
   */
  attachTransientWhisper(
    petId: PetId, agent: Agent, requestId: string, message: UserMessage, token: symbol, controller: AbortController,
  ): boolean {
    return this.whispers.attachTransientWhisper(petId, agent, requestId, message, token, controller)
  }
  /**
   * 仅向仍有效的目标宠物发布临时生成的文本。
   * @param petId Identifier of the pet addressed by the operation.
   * @param agent Live Agent associated with the current Session.
   * @param requestId Identifier connecting this request to its response or prepared candidate.
   * @param message Message to inspect or route to the owning surface.
   * @param token Token identifying the current owner or pending operation.
   * @param output Validated result reported by the provider.
   * @param avoidRepeat Whether automatic chatter should skip a near repeat.
   * @returns Whether the identified transient whisper was completed.
   */
  completeTransientWhisper(
    petId: PetId, agent: Agent, requestId: string, message: UserMessage, token: symbol, output: string, avoidRepeat = false,
  ): boolean {
    return this.whispers.completeTransientWhisper(petId, agent, requestId, message, token, output, avoidRepeat)
  }
  /**
   * Supply the previous transient line to generation in the same Session.
   * @param petId - Identity of the pet generating the next line.
   * @param session - The admitted live root Session.
   * @returns The previous line when it belongs to that Session.
   */
  previousWhisperText(petId: PetId, session: Session): string | undefined {
    return this.whispers.previousWhisperText(petId, session)
  }
  /**
   * 移除未完成的临时请求；宠物删除和关闭后迟到结果安全丢弃。
   * @param petId Identifier of the pet addressed by the operation.
   * @param requestId Identifier connecting this request to its response or prepared candidate.
   * @param token Token identifying the current owner or pending operation.
   */
  failTransientWhisper(petId: PetId, requestId: string, token: symbol): void {
    this.whispers.failTransientWhisper(petId, requestId, token)
  }
  /**
   * Cancel the matching chatter request of the selected pet.
   * @param petId 目标宠物。
   * @param requestId 原请求身份。
   * @param token 可选的确切登记身份。
   * @returns 是否撤销该请求；不停止其他会话工作。
   */
  cancelWhisperFor(petId: PetId, requestId: string, token?: symbol): boolean {
    return this.whispers.cancelWhisperFor(petId, requestId, token)
  }
  /**
   * Project a transient silent bubble onto enabled, ready pets without touching Session history or TTS.
   * @param sessionId - Optional active Session associated with the notice, or `null`.
   * @param noticeText - Bounded single bubble line without control characters.
   * @param ttlMs - Lifetime in milliseconds before auto-clearing (default 6,000 ms).
   * @param options - Optional interactive bubble metadata (`noticeId`, max-2 `actions`, `priority`).
   * @returns True when at least one ready pet accepted the transient silent notice.
   */
  pushSilentNotice(
    sessionId: SessionId | null, noticeText: string, ttlMs = 6_000, options?: PetSilentNoticeOptions,
  ): boolean {
    return this.whispers.pushSilentNotice(sessionId, noticeText, ttlMs, options)
  }
  /**
   * 订阅成功投递到就绪桌宠的静默主动气泡，用于将主动搭话同步记录到短期上下文历史。
   * @param listener - 成功投递到宠物时的回调。
   * @returns 取消订阅函数。
   */
  subscribeSilentNotices(listener: (notice: PetSilentNoticeEvent) => void): () => void {
    return this.whispers.subscribeSilentNotices(listener)
  }
  /**
   * Clear any active silent notice bubbles across all pets immediately (e.g., on silence or panic mute).
   * @returns True when at least one active silent notice was cleared.
   */
  clearSilentNotices(): boolean {
    return this.whispers.clearSilentNotices()
  }
  /**
   * Record an accepted `avenlo-pet` quick-chat input request so its turn reply can be echoed.
   * @param sessionId - Target root Session identifier.
   * @param requestId - Unique pet quick-chat request identifier.
   */
  trackChatInput(sessionId: SessionId, requestId: string): void {
    this.chatState.trackChatInput(sessionId, requestId)
  }
  /**
   * Record one Host-enqueued `avenlo-pet` message in memory for cross-plugin owner verification.
   * @param sessionId - Owning root Session identifier.
   * @param messageId - Enqueued user message identifier.
   * @param requestId - Originating pet request identifier.
   * @param textValue - Verified non-empty message text.
   */
  recordVerifiedPetMessage(sessionId: string, messageId: string, requestId: string, textValue: string): void {
    this.chatState.recordVerifiedPetMessage(sessionId, messageId, requestId, textValue)
  }
  /**
   * Look up verified non-empty text for a Host-enqueued `avenlo-pet` message within TTL.
   * @param sessionId - Owning root Session identifier.
   * @param messageId - Enqueued user message identifier.
   * @returns Verified message text if found within TTL, else `undefined`.
   */
  verifiedPetTextForMessage(sessionId: string, messageId: string): string | undefined {
    return this.chatState.verifiedPetTextForMessage(sessionId, messageId)
  }
  /**
   * Verify whether `(sessionId, messageId)` matches a Host-enqueued `avenlo-pet` user message.
   * @param sessionId - Owning root Session identifier.
   * @param messageId - Enqueued user message identifier.
   * @param requestId - Optional request identifier to match strictly.
   * @returns `true` if the message is a valid unexpired Host-enqueued pet message.
   */
  isVerifiedPetMessage(sessionId: string, messageId: string, requestId?: string): boolean {
    return this.chatState.isVerifiedPetMessage(sessionId, messageId, requestId)
  }
  /**
   * Clear verified `avenlo-pet` records when its owning Session is disposed.
   * @param sessionId - Disposed root Session identifier.
   */
  clearVerifiedPetSession(sessionId: string): void {
    this.chatState.clearVerifiedPetSession(sessionId)
  }
  /**
   * Publish an ephemeral or custom concise chat reply into the active `watchChatReplies` stream.
   * @param input - Reply metadata including `requestId`, `text`, and optional `sessionId`/`turn`.
   * @returns `true` if a concise non-duplicate reply was broadcast to subscribers.
   */
  publishChatReply(input: { requestId: string; sessionId?: string; turn?: number; text: string }): boolean {
    return this.chatState.publishChatReply(input)
  }
  /**
   * Subscribe to completed quick-chat replies originating from `source.kind === 'avenlo-pet'`.
   * @param listener - Callback invoked with each published quick-chat reply view.
   * @returns Unsubscribe disposer removing `listener`.
   */
  subscribeChatReplies(listener: (reply: PetChatReplyView) => void): () => void {
    return this.chatState.subscribeChatReplies(listener)
  }
  /**
   * Stream completed quick-chat replies (`source.kind === 'avenlo-pet'`) until `signal` aborts.
   * @param signal - Cancellation signal terminating the async iterable stream.
   * @returns Async iterable yielding unexpired quick-chat reply views.
   */
  watchChatReplies(signal: AbortSignal): AsyncIterable<PetChatReplyView> {
    return this.chatState.watchChatReplies(signal)
  }
  /**
   * Observe Session lifecycle events to extract concise replies for `avenlo-pet` quick-chat turns.
   * @param session - Source root Session emitting the event.
   * @param event - Committed Session event to inspect.
   */
  observeChatSessionEvent(session: Session, event: SessionEvent): void {
    this.chatState.observeChatSessionEvent(session, event)
  }
  /**
   * Generate or schedule transient chatter for the selected pet.
   * @param petId 目标宠物。
   * @returns 尚未过期的定向短句，null 不表示显示失败。
   */
  whisperFor(petId: PetId): PetWhisperView | null {
    return this.whispers.whisperFor(petId)
  }
  /**
   * Track attachment of an Agent to the pending chatter request.
   * @param agent 执行 Agent。
   * @param message 被领取的消息。
   * @param turn 消息所属轮次。
   */
  observeWhisperClaim(agent: Agent, message: UserMessage, turn: number): void {
    this.whispers.observeWhisperClaim(agent, message, turn)
  }
  /**
   * Discard pending chatter associated with a rejected handoff.
   * @param agent 执行 Agent。
   * @param message 被移除或替换的原消息。
   */
  observeWhisperDiscard(agent: Agent, message: UserMessage): void {
    this.whispers.observeWhisperDiscard(agent, message)
  }
  /**
   * Clear chatter state owned by the disposed Agent.
   * @param agent 已退出的确切 Agent；不会影响同 ID 的后续生命周期。
   */
  observeWhisperAgentDisposed(agent: Agent): void {
    this.whispers.observeWhisperAgentDisposed(agent)
  }
  /**
   * Advance the matching chatter request when a Session event arrives.
   * @param session 确切原会话。
   * @param event 已提交的会话事件。
   */
  observeWhisperSessionEvent(session: Session, event: SessionEvent): void {
    this.whispers.observeWhisperSessionEvent(session, event)
  }

  private assertBudget(view: PetView): void {
    assertPetViewBudget(view, this.limits.maxSnapshotBytes)
  }
  private assertWriteBudget(view: PetView, workEnabled: boolean): void {
    assertPetWriteBudget(view, workEnabled, this.limits.maxSnapshotBytes)
  }
  private assertCollectionBudget(collection: PetCollectionState): void {
    assertPetCollectionBudget(buildCollectionSummary(collection), this.limits.maxSnapshotBytes)
  }
  private runtimeView(runtime: PetRuntime): PetView {
    return projectRuntimeView(runtime, this.workTracker.entries(), this.limits.maxSnapshotBytes)
  }
  private candidateView(runtime: PetRuntime, next: PetState, appearance: ValidatedAppearance | null): PetView {
    return projectCandidateView(runtime, next, appearance, this.workTracker.entries(), this.limits.maxSnapshotBytes)
  }

  /**
   * Read the view addressed by the legacy single-pet entry point.
   * @returns 路径无关快照；revision仅代表持久提交，不是流帧号。
   */
  view(): PetView { return this.viewFor(LEGACY_PET_ID) }
  /**
   * Read the current view of the selected pet.
   * @param petId 宠物实例。
   * @returns 仅该宠物的持久和运行态视图。
   */
  viewFor(petId: PetId): PetView { return this.runtimeView(this.runtime(petId)) }
  /**
   * Read a snapshot of the in-memory pet collection.
   * @returns 当前Store已提交的集合摘要；不包含素材路径或运行态。
   */
  collectionView(): PetCollectionView {
    this.requireFreshCollection()
    return buildCollectionSummary(this.collection)
  }
  /**
   * Read a snapshot of the in-memory pet collection without synchronous disk reads.
   * @returns 当前内存已提交的集合摘要；绝不调用 `readFileSync`。
   */
  cachedCollectionView(): PetCollectionView {
    this.live()
    return projectCachedCollectionView(this.collection.revision, this.runtimes)
  }
  /**
   * Read active pet's enabled state and desktop-interaction preferences from memory without disk reads.
   * @returns Active pet enabled flag and normalized desktop-interaction settings, or `undefined` if empty.
   */
  cachedDesktopInteraction(): { readonly enabled: boolean; readonly config: PetDesktopInteractionConfig } | undefined {
    this.live()
    return projectCachedDesktopInteraction(this.runtimes)
  }
  /**
   * Reload the durable collection before returning its snapshot.
   * @param signal 读取取消。
   * @returns 与磁盘同步后的集合摘要；同步或读取失败会向调用方传播。
   */
  async readCollectionView(signal: AbortSignal): Promise<PetCollectionView> {
    signal.throwIfAborted()
    this.live()
    if (this.hasMatchingPersistedStat()) return buildCollectionSummary(this.collection)
    if (this.refreshFailure === undefined) {
      try {
        if (readFileSync(this.path).equals(this.persistedBytes)) {
          this.recordPersistedStat()
          return buildCollectionSummary(this.collection)
        }
        this.persistedStat = undefined
      } catch (error) {
        this.persistedStat = undefined
        if (!isTransientReadError(error)) throw error
      }
    }
    return this.locked(signal, () => buildCollectionSummary(this.collection))
  }
  /**
   * 按模板创建独立状态，引用同一已确认素材；旧成长事件与运行态不复制。
   * @param templatePetId 模板实例。
   * @param name Name of the requested resource or action.
   * @param expectedCollectionRevision Collection revision last read by the caller.
   * @param signal 提交前取消。
   * @returns The new pet identity and confirmed collection snapshot.
   */
  async addPet(
    templatePetId: PetId, name: string, expectedCollectionRevision: number, signal: AbortSignal,
  ): Promise<{ petId: PetId; collection: PetCollectionView }> {
    const templateId = parsePetId(templatePetId), validName = text(name, 64)
    return this.locked(signal, async (collection) => {
      const staged = await stageAddedPetCollection({
        collection, templateId, validName, expectedCollectionRevision,
        limits: this.limits, assets: this.assets, work: this.workTracker.entries(),
      })
      try {
        signal.throwIfAborted(); this.live()
        await this.persistCollection(staged.serialized, staged.committed.state)
      } catch (error) { staged.runtime.playback.dispose(); throw error }
      this.runtimes.set(staged.petId, staged.runtime)
      this.changedCollection()
      return { petId: staged.petId, collection: buildCollectionSummary(this.collection) }
    })
  }
  private withPreparedPet<T>(
    petId: PetId,
    signal: AbortSignal,
    run: (id: PetId, runtime: PetRuntime) => Promise<T>,
  ): Promise<T> {
    this.live(); signal.throwIfAborted()
    const id = parsePetId(petId)
    if (this.needsPetRefresh(id)) {
      return this.refreshFromDisk(signal).then(() => run(id, this.runtime(id)))
    }
    return run(id, this.runtime(id))
  }
  /**
   * 删除集合成员但保留共享素材；至少保留一只宠物。
   * @param petId 待删除实例。
   * @param expectedCollectionRevision Collection revision last read by the caller.
   * @param signal Cancellation signal for the owning request or subscription.
   * @returns 提交后的集合摘要。
   */
  async removePet(petId: PetId, expectedCollectionRevision: number, signal: AbortSignal): Promise<PetCollectionView> {
    return this.withPreparedPet(petId, signal, (id, runtime) => this.locked(signal, async (collection) => {
      const staged = stageRemovedPetCollection({ collection, petId: id, expectedCollectionRevision, limits: this.limits })
      signal.throwIfAborted(); this.live()
      runtime.writing = true
      try {
        await this.persistCollection(staged.serialized, staged.committed.state)
        teardownRemovedRuntime(runtime, (rt, removal) => { this.whispers.clearWhisper(rt, removal) })
        this.runtimes.delete(id)
        this.notify(runtime.observers)
        runtime.observers.clear()
        this.changedCollection()
        return buildCollectionSummary(this.collection)
      } finally { runtime.writing = false }
    }))
  }
  private async reconcile(collection: PetCollectionRead, bytes: Buffer, signal: AbortSignal): Promise<void> {
    if (bytes.equals(this.persistedBytes)) {
      this.refreshFailure = undefined
      this.recordPersistedStat()
      return
    }
    const changed = await prepareExternalReconcile({
      collection,
      currentCollectionRevision: this.collection.revision,
      runtimes: this.runtimes,
      limits: this.limits,
      assets: this.assets,
      work: this.workTracker.entries(),
      signal,
      assertLive: () => { this.live() },
    })
    this.collection = collection.state
    this.persistedBytes = Buffer.from(bytes)
    this.refreshFailure = undefined
    this.recordPersistedStat()
    const { removedRuntimes, updatedRuntimes } = applyExternalReconcile({
      collection: collection.state,
      runtimes: this.runtimes,
      changed,
      clearWhisper: (runtime, removal) => { this.whispers.clearWhisper(runtime, removal) },
      invalidate: (runtime) => { this.invalidate(runtime) },
    })
    for (const runtime of removedRuntimes) { this.notify(runtime.observers); runtime.observers.clear() }
    for (const runtime of updatedRuntimes) this.notify(runtime.observers)
    this.changedCollection()
  }
  private async locked<T>(signal: AbortSignal, operation: (collection: PetCollectionRead) => Promise<T> | T): Promise<T> {
    this.live(); signal.throwIfAborted()
    const pending = withFileLock(this.path, async () => {
      this.live(); signal.throwIfAborted()
      const bytes = await readStateBytesWithRetry(this.path, signal)
      const collection = parseCollection(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)), this.limits)
      await this.reconcile(collection, bytes, signal)
      return operation(collection)
    }, { signal, waitMs: PET_WRITER_WAIT_MS })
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
  private compare(current: PetState, expected: number): void {
    if (current.revision !== expected) throw new Error('pet: revision conflict')
  }
  private invalidate(runtime: PetRuntime): void {
    if (runtime.command) runtime.playback.requestCancel(runtime.command, 'renderer-invalidated')
    this.whispers.clearWhisper(runtime, 'deferred')
    runtime.generation++
    runtime.ready = false
  }
  private async persistCollection(serialized: string, state: PetCollectionState): Promise<void> {
    await writeFileAtomic(this.path, serialized, { mode: 0o600, dirMode: 0o700 })
    this.persistedBytes = Buffer.from(serialized)
    this.recordPersistedStat()
    this.collection = state
  }
  private async commit(
    petId: PetId, runtime: PetRuntime, next: PetState, appearance: ValidatedAppearance | null, signal: AbortSignal,
    collection: PetCollectionRead, preparedLease?: Pending,
  ): Promise<PetView> {
    const valid = parseState(next, this.limits)
    this.assertWriteBudget(this.candidateView(runtime, valid, appearance), valid.profile.workEnabled); signal.throwIfAborted(); this.live()
    const root = { format: 2, revision: collection.state.revision, pets: { ...collection.rawPets, [petId]: valid } }
    const committed = parseCollection(root, this.limits)
    this.assertCollectionBudget(committed.state)
    const serialized = JSON.stringify(root) + '\n'
    runtime.writing = true
    try {
      await this.persistCollection(serialized, committed.state)
      // Inspect the transaction after I/O, not a boolean captured before a possible detach.
      const invalidates = preparedLease === undefined
        ? runtime.pending !== undefined || runtime.state.boundSessionId !== valid.boundSessionId || runtime.state.enabled !== valid.enabled
        : preparedLease.revoked || runtime.pending !== preparedLease
      runtime.state = valid; runtime.appearance = appearance; replacePending(runtime)
      if (invalidates) this.invalidate(runtime)
      this.changedPet(runtime); return this.runtimeView(runtime)
    } finally { runtime.writing = false }
  }
  private async prepare(
    petId: PetId, runtime: PetRuntime, current: PetState, next: PetState, signal: AbortSignal,
    origin: Pending['origin'], collection: PetCollectionRead,
  ): Promise<PetView> {
    const changing = next.appearance !== null && (
      current.appearance === null || current.appearance.id !== next.appearance.id
      || current.appearance.version !== next.appearance.version
    )
    if (!changing && next.appearance && current.appearance) next.appearance.revision = current.appearance.revision
    next.revision = current.revision + 1
    const valid = parseState(next, this.limits)
    const appearance = valid.appearance === null ? null : await this.assets.load(valid.appearance.id, valid.appearance.version)
    this.assertWriteBudget(this.candidateView(runtime, valid, appearance), valid.profile.workEnabled); signal.throwIfAborted(); this.live()
    if (!changing) return this.commit(petId, runtime, valid, appearance, signal, collection)
    const selection = valid.appearance
    if (appearance === null || selection === null) throw new Error('pet: changed appearance selection required')
    const requestId = randomUUID()
    this.assertBudget(projectPendingCandidateView({
      runtime,
      preview: appearance,
      appearanceRevision: selection.revision,
      work: this.workTracker.entries(),
      maxSnapshotBytes: this.limits.maxSnapshotBytes,
      requestId,
    }))
    const releaseAsset = await this.assets.holdCandidate(appearance.id, appearance.version)
    if (signal.aborted || this.disposed || this.closing) {
      releaseAsset()
      signal.throwIfAborted()
      this.live()
    }
    const pending: Pending = { requestId, expected: current.revision, next: { ...valid, appearance: selection },
      appearance, origin, phase: 'prepared', revoked: false, releaseAsset }
    replacePending(runtime, pending)
    this.invalidate(runtime); this.changedPet(runtime); return this.runtimeView(runtime)
  }

  /**
   * 读取自定义形象和当前占用状态，处理删除时还会重查引用。
   * @param signal 取消信号。
   * @returns The installed custom appearance versions and their current use.
   */
  async listCustomAppearances(signal: AbortSignal): Promise<PetCustomAppearance[]> {
    return this.locked(signal, async ({ state }) => {
      const installed = await this.assets.listCustom()
      return Promise.all(installed.map(async entry => ({
        ...entry,
        used: collectionReferencesAppearance(state, entry.id, entry.version) || await this.assets.isHeld(entry.id, entry.version),
      })))
    })
  }
  /**
   * 删除确实未被任何宠物、成长阶段或同机候选引用的指定自定义版本。
   * @param id 形象身份。
   * @param version Version of the resource or to-do identified by this operation.
   * @param signal Cancellation signal for the owning request or subscription.
   */
  async removeCustomAppearance(id: string, version: string, signal: AbortSignal): Promise<void> {
    id = text(id)
    version = text(version)
    await this.locked(signal, async ({ state }) => {
      if (collectionReferencesAppearance(state, id, version) || await this.assets.isHeld(id, version)) {
        throw new Error('pet: appearance in use')
      }
      const installed = await this.assets.listCustom()
      if (!installed.some(entry => entry.id === id && entry.version === version)) throw new Error('pet: unknown custom appearance')
      await this.assets.removeCustom(id, version, signal)
    })
  }
  /**
   * Consume a live renderer gesture once, or a completed owner-requested feeding playback.
   * @param petId - Exact pet carrying the renderer state.
   * @param generation - Current ready renderer generation.
   * @param token - Explicit sleep/gesture sequence or ended owner playback identifier.
   * @returns True for a current, previously unseen interaction.
   */
  claimUserInteraction(
    petId: PetId,
    generation: number,
    token: { sleepOrdinal: number } | { gestureOrdinal: number } | { feedingPlayback: string },
  ): boolean {
    return claimRuntimeUserInteraction(this.runtime(petId), generation, token)
  }

  /**
   * Read pruned `digest.id -> surfacedAtMs` cooldown timestamps persisted for the active or selected pet.
   * @param petId - Optional target pet identifier.
   * @param nowMs - Current epoch timestamp used to filter entries older than 14 days.
   * @returns Bounded copy of recent surfaced digest timestamps.
   */
  readSurfacedDigestIds(petId?: PetId, nowMs = Date.now()): Record<string, number> {
    if (this.disposed || this.closing) return {}
    const targetId = resolveOptionalRuntimePetId(this.runtimes, petId)
    const runtime = targetId === undefined ? undefined : this.runtimes.get(targetId)
    return runtime === undefined ? {} : (pruneSurfacedDigestIds(runtime.state.surfacedDigestIds, nowMs) ?? {})
  }
  /**
   * Persist one newly surfaced global memory digest identifier with bounded pruning (`<= 64`, `<= 14d`).
   * @param id - Surfaced memory digest identifier.
   * @param atMs - Epoch timestamp when the bubble surfaced.
   * @param petId - Optional target pet identifier.
   */
  async recordSurfacedDigest(id: string, atMs: number, petId?: PetId): Promise<void> {
    if (this.disposed || this.closing) return
    const cleanId = text(id, 256)
    if (!Number.isFinite(atMs) || atMs < 0) throw new Error('pet: invalid surfaced digest timestamp')
    await this.locked(this.syncAbort.signal, async (collection) => {
      if (this.disposed || this.closing) return
      const targetId = resolveOptionalRuntimePetId(this.runtimes, petId)
      if (targetId === undefined) return
      const current = collection.state.pets[targetId]
      const runtime = this.runtimes.get(targetId)
      if (current === undefined || runtime === undefined || runtime.pending !== undefined || runtime.writing) return
      const next = buildNextSurfacedDigestState(current, cleanId, atMs)
      if (next !== undefined) await this.commit(targetId, runtime, next, runtime.appearance, this.syncAbort.signal, collection)
    })
  }
  /**
   * Apply or clear a transient companion mood label for the selected pet without mutating durable persona files.
   * @param petId - Target pet identifier (defaults to `LEGACY_PET_ID` or first pet).
   * @param moodLabel - Candidate mood label string.
   * @returns Sanitized mood label stored in runtime memory, or `undefined` when cleared.
   */
  applyMoodLabel(petId: PetId | string | undefined, moodLabel: string | undefined): string | undefined {
    return this.disposed || this.closing ? undefined : applyRuntimeMoodLabel(this.runtimes, petId, moodLabel)
  }
  /**
   * Check whether the user explicitly put the selected pet to sleep during the current session.
   * @param petId - Optional target pet identifier.
   * @returns `true` only when explicit user-initiated sleep is active.
   */
  isUserSleeping(petId?: PetId | string): boolean {
    return !this.disposed && !this.closing && isRuntimeUserSleeping(this.runtimes, petId)
  }
  /**
   * Record a tactile gesture, hydration/feeding treat, or explicit sleep/wake transition in runtime memory.
   * @param petId - Optional target pet identifier.
   * @param action - Performed interaction kind (`'sleep' | 'wake' | 'feed' | 'drink' | 'petting' | 'poke' | 'tickle' | 'soothe'`).
   * @returns `true` when an enabled pet runtime accepted the interaction marker.
   */
  recordPetInteraction(
    petId: PetId | string | undefined,
    action: 'sleep' | 'wake' | 'feed' | 'drink' | 'petting' | 'poke' | 'tickle' | 'soothe',
  ): boolean {
    return !this.disposed && !this.closing && recordRuntimePetInteraction(this.runtimes, petId, action)
  }
  /**
   * Persist a new `PetVibePreset` on the selected pet's `pet.json` profile without touching `persona.json`.
   * @param petId - Optional target pet identifier.
   * @param vibePreset - Desired vibe preset tier.
   * @param signal - Request cancellation signal.
   * @returns Updated `PetView` after atomic persistence.
   */
  async setVibePreset(petId: PetId | string | undefined, vibePreset: PetVibePreset, signal: AbortSignal): Promise<PetView> {
    return this.updateProactiveSettings({ ...pickDefined({ petId }), vibePreset }, signal)
  }
  /**
   * Atomically update proactive chat & L0 ambient sight settings in `pet.json` under file lock without CAS races.
   * @param request - Partial proactive chat and ambient sight settings.
   * @param signal - Request cancellation signal.
   * @returns Updated `PetView`.
   */
  async updateProactiveSettings(request: ProactiveSettingsPatch, signal: AbortSignal): Promise<PetView> {
    this.live()
    signal.throwIfAborted()
    const normalizedHotkey = validateProactiveSettingsPatch(request)
    return this.locked(signal, async (collection) => {
      const targetId = resolveCollectionTargetPetId(collection.state, request.petId)
      const current = targetId === undefined ? undefined : collection.state.pets[targetId]
      const runtime = targetId === undefined ? undefined : this.runtimes.get(targetId)
      if (targetId === undefined || current === undefined || runtime === undefined) throw new Error('pet: unknown or removed pet')
      if (runtime.pending) throw new Error('pet: pending appearance confirmation')
      const nextProfile = mergeProactiveProfile(current.profile, request, normalizedHotkey)
      return this.prepare(targetId, runtime, current, updateState(current, { profile: nextProfile }), signal, 'appearance', collection)
    })
  }
  /**
   * Change settings through the legacy single-pet entry point.
   * @param update owner设定。
   * @param expectedRevision 已展示的持久修订。
   * @param signal 提交前取消。
   * @returns 已提交或待实际解码确认的状态。
   */
  async configure(update: PetUpdate, expectedRevision: number, signal: AbortSignal): Promise<PetView> {
    return this.configureFor(LEGACY_PET_ID, update, expectedRevision, signal)
  }
  /**
   * Apply a revision-checked settings change to one pet.
   * @param petId 宠物实例。
   * @param update owner设定。
   * @param expectedRevision 已见单宠修订。
   * @param signal 提交前取消。
   * @returns 已提交或待确认视图。
   */
  async configureFor(petId: PetId, update: PetUpdate, expectedRevision: number, signal: AbortSignal): Promise<PetView> {
    return this.withPreparedPet(petId, signal, (id, runtime) => {
      const pending = runtime.pending
      // 关闭成长可撤销尚未进入writer的候选，包括仍在异步验证素材的确认。
      if (pending && pending.origin === 'growth' && pending.phase === 'prepared' && pending.expected === expectedRevision
        && runtime.state.revision === expectedRevision && update.growth?.enabled === false
        && Object.keys(update).length === 1 && Object.keys(update.growth).length === 1) {
        pending.revoked = true
        replacePending(runtime)
        this.invalidate(runtime); this.changedPet(runtime)
      }
      return this.lockedFor(id, runtime, signal, async (current, collection) => {
        this.compare(current, expectedRevision)
        const adjustsGrowth = runtime.pending?.origin === 'growth' && update.growth !== undefined && Object.keys(update).length === 1
        if (runtime.pending && !adjustsGrowth && !(update.enabled === false && Object.keys(update).length === 1)) throw new Error('pet: pending appearance confirmation')
        const stageSelected = update.growth?.currentStageId !== undefined && update.growth.currentStageId !== null
        const stageMappingChanged = update.appearance === undefined && update.growth?.stages !== undefined
        return this.prepare(id, runtime, current, updateState(current, update), signal, stageSelected || stageMappingChanged ? 'growth' : 'appearance', collection)
      })
    })
  }
  /**
   * Prepare an imported appearance through the single-pet entry point.
   * @param manifestJson 形象声明。
   * @param files 相对路径素材。
   * @param expectedRevision CAS修订。
   * @param signal 提交前取消。
   * @returns pending候选，未永久换形。
   */
  async importAppearance(manifestJson: string, files: PetImportFile[], expectedRevision: number, signal: AbortSignal): Promise<PetView> {
    return this.importAppearanceFor(LEGACY_PET_ID, manifestJson, files, expectedRevision, signal)
  }
  private async importAppearanceCandidate(
    petId: PetId,
    expectedRevision: number,
    signal: AbortSignal,
    loadPreview: () => Promise<ValidatedAppearance> | ValidatedAppearance,
    installCandidate: () => Promise<ValidatedAppearance>,
  ): Promise<PetView> {
    return this.withPreparedPet(petId, signal, (id, runtime) => this.lockedFor(id, runtime, signal, async (current, collection) => {
      if (runtime.pending) throw new Error('pet: pending appearance confirmation')
      this.compare(current, expectedRevision)
      const preview = await loadPreview()
      assertImportAppearanceCandidateBudget({
        current, runtime, preview, limits: this.limits, work: this.workTracker.entries(),
      })
      signal.throwIfAborted()
      const candidate = await installCandidate()
      return this.prepare(id, runtime, current, updateState(current, { appearance: { id: candidate.id, version: candidate.version } }), signal, 'appearance', collection)
    }))
  }
  /**
   * Prepare a validated custom appearance candidate for the selected pet.
   * @param petId 宠物实例。
   * @param manifestJson 形象声明。
   * @param files 素材。
   * @param expectedRevision 单宠修订。
   * @param signal 提交前取消。
   * @returns 待确认视图。
   */
  async importAppearanceFor(
    petId: PetId, manifestJson: string, files: PetImportFile[], expectedRevision: number, signal: AbortSignal,
  ): Promise<PetView> {
    return this.importAppearanceCandidate(
      petId, expectedRevision, signal,
      () => this.assets.preview(manifestJson, files),
      () => this.assets.install(manifestJson, files, signal),
    )
  }
  /**
   * 用户主动选择随包提供的固定原版素材；仍需 renderer 确认后生效。
   * @param petId Identifier of the pet addressed by the operation.
   * @param expectedRevision State revision last read by the caller.
   * @param signal Cancellation signal for the owning request or subscription.
   * @returns The selected pet with its built-in appearance candidate prepared.
   */
  async importBuiltinPetAppearance(petId: PetId, expectedRevision: number, signal: AbortSignal): Promise<PetView> {
    return this.importAppearanceCandidate(
      petId, expectedRevision, signal,
      () => this.assets.previewBuiltin(),
      () => this.assets.installBuiltin(signal),
    )
  }
  /**
   * Resolve a prepared appearance through the single-pet entry point.
   * @param requestId 精确候选身份。
   * @param success 实际解码结果。
   * @param reason 失败说明，不持久化。
   * @param signal 提交前取消。
   * @returns 新有效形态或保留旧形态的状态。
   */
  async confirmAppearance(requestId: string, success: boolean, reason: string, signal: AbortSignal): Promise<PetView> {
    return this.confirmAppearanceFor(LEGACY_PET_ID, requestId, success, reason, signal)
  }
  /**
   * Confirm or cancel the matching appearance candidate.
   * @param petId 宠物实例。
   * @param requestId 候选身份。
   * @param success 实际解码结果。
   * @param reason 失败说明。
   * @param signal 提交前取消。
   * @returns 该宠当前视图。
   */
  async confirmAppearanceFor(petId: PetId, requestId: string, success: boolean, reason: string, signal: AbortSignal): Promise<PetView> {
    this.live(); signal.throwIfAborted()
    if (Buffer.byteLength(reason) > 512) throw new Error('pet: confirmation reason byte limit')
    return this.withPreparedPet(petId, signal, (id, runtime) => this.lockedFor(id, runtime, signal, async (current, collection) => {
      const pending = runtime.pending
      if (!pending || pending.requestId !== requestId) throw new Error('pet: unknown pending request')
      if (!success) { replacePending(runtime); this.invalidate(runtime); this.changedPet(runtime); return this.runtimeView(runtime) }
      this.compare(current, pending.expected)
      const generation = runtime.generation
      const checked = await this.assets.load(pending.appearance.id, pending.appearance.version)
      this.live(); signal.throwIfAborted()
      if (this.runtimes.get(id) !== runtime || runtime.pending !== pending || pending.revoked || runtime.generation !== generation || runtime.state.revision !== pending.expected) throw new Error('pet: revoked pending appearance lease')
      // 同步租约复核至进入原子writer之间无await；writer开始后不回滚，断开仍保留新的代次/未就绪状态。
      pending.phase = 'committing'
      try { return await this.commit(id, runtime, pending.next, checked, signal, collection, pending) }
      finally {
        if (runtime.pending === pending) {
          if (this.wasRevoked(pending)) replacePending(runtime)
          else pending.phase = 'prepared'
        }
      }
    }))
  }
  private wasRevoked(pending: Pending): boolean { return pending.revoked }
  /**
   * Read an action asset through the single-pet entry point.
   * @param id 当前或候选形象。
   * @param version 版本。
   * @param name 已准入动作。
   * @param signal 读取取消。
   * @returns 单素材及摘要，无绝对路径。
   */
  async asset(id: string, version: string, name: string, signal: AbortSignal): Promise<PetAsset> {
    return this.assetFor(LEGACY_PET_ID, id, version, name, signal)
  }
  /**
   * Read the requested action asset for the selected pet and appearance.
   * @param petId 宠物实例。
   * @param id 当前或候选形象。
   * @param version 版本。
   * @param name 已准入动作。
   * @param signal 读取取消。
   * @returns 单素材。
   */
  async assetFor(petId: PetId, id: string, version: string, name: string, signal: AbortSignal): Promise<PetAsset> {
    return this.withPreparedPet(petId, signal, async (key, runtime) => {
      if (![runtime.appearance, runtime.pending?.appearance].some(row => row?.id === id && row.version === version)) throw new Error('pet: asset appearance not current or pending')
      const asset = await this.assets.asset(id, version, name, signal)
      signal.throwIfAborted(); this.live()
      if (this.needsPetRefresh(key)) await this.refreshFromDisk(signal)
      if (this.runtimes.get(key) !== runtime) throw new Error('pet: unknown or removed pet')
      if (![runtime.appearance, runtime.pending?.appearance].some(row => row?.id === id && row.version === version)) throw new Error('pet: asset appearance not current or pending')
      return asset
    })
  }
  /**
   * Apply a growth event through the single-pet entry point.
   * @param session 真实根会话。
   * @param targetStageId Growth stage to apply to the selected pet.
   * @param eventId Idempotency key identifying this event.
   * @param expectedRevision CAS修订。
   * @param signal Cancellation signal for the owning request or subscription.
   * @returns 候选或已提交状态，重复事件不重复成长。
   */
  async grow(
    session: SessionId, targetStageId: string, eventId: string, expectedRevision: number, signal: AbortSignal,
  ): Promise<PetView> {
    return this.growFor(LEGACY_PET_ID, session, targetStageId, eventId, expectedRevision, signal)
  }
  /**
   * Prepare a growth stage transition for the selected pet.
   * @param petId 宠物实例。
   * @param _session Owning Session supplied by the Remote dispatcher.
   * @param targetStageId Growth stage to apply to the selected pet.
   * @param eventId 事件身份。
   * @param expectedRevision State revision last read by the caller.
   * @param signal Cancellation signal for the owning request or subscription.
   * @param requireSoleLegacy 为true时在写锁内要求唯一旧宠。
   * @returns The selected pet after preparing the requested growth transition.
   */
  async growFor(
    petId: PetId, _session: SessionId, targetStageId: string, eventId: string,
    expectedRevision: number, signal: AbortSignal, requireSoleLegacy = false,
  ): Promise<PetView> {
    this.live(); signal.throwIfAborted(); text(eventId, 256); text(targetStageId)
    const id = parsePetId(petId)
    if (requireSoleLegacy) return this.locked(signal, async (collection) => {
      const current = collection.state.pets[id], runtime = this.runtimes.get(id)
      if (id !== LEGACY_PET_ID || Object.keys(collection.state.pets).length !== 1 || current === undefined || runtime === undefined) {
        throw new Error('pet: 存在多个桌宠或原桌宠已删除，请指定 pet_id')
      }
      return this.applyGrowth(id, runtime, current, collection, targetStageId, eventId, expectedRevision, signal)
    })
    return this.withPreparedPet(id, signal, (resolvedId, runtime) =>
      this.lockedFor(resolvedId, runtime, signal, async (current, collection) =>
        this.applyGrowth(resolvedId, runtime, current, collection, targetStageId, eventId, expectedRevision, signal)))
  }
  private async applyGrowth(
    id: PetId, runtime: PetRuntime, current: PetState, collection: PetCollectionRead,
    targetStageId: string, eventId: string, expectedRevision: number, signal: AbortSignal,
  ): Promise<PetView> {
    const plan = buildGrowthTransitionState({
      runtime, current, targetStageId, eventId, expectedRevision, maxGrowthEvents: this.limits.maxGrowthEvents,
    })
    if (plan.duplicate) return this.runtimeView(runtime)
    return this.prepare(id, runtime, current, plan.next, signal, 'growth', collection)
  }
  /**
   * Update the desktop pet work-state display.
   * @param sessionId 产生事件的原根会话。
   * @param state 新档位；null 清除该会话。
   * @param task 可选任务详情。
   * @param title 可选会话短标题（最多保留 24 个字符）。
   */
  setWork(sessionId: string, state: PetWorkState | null, task?: string | null, title?: string | null): void {
    this.workTracker.setWork(sessionId, state, task, title)
  }
  /**
   * Record the work task feeding desktop pet status arbitration.
   * @param sessionId 原根会话。
   * @param task todo 当前项；没有活动条目时不制造幽灵条目。
   */
  setWorkTask(sessionId: string, task: string | null): void {
    this.workTracker.setWorkTask(sessionId, task)
  }
  /**
   * Clear any cached work-state arbitration entry when a root Session is disposed.
   * @param sessionId 已退出原根会话身份。
   * @returns 若存在旧条目并已清理则返回 `true`。
   */
  clearWork(sessionId: string): boolean {
    return this.workTracker.clearWork(sessionId)
  }
  /**
   * Read the appearance action catalog through the single-pet entry point.
   * @param id 当前或候选形象。
   * @param version 版本。
   * @returns 完整机械动作目录，不进入16 KiB状态投影。
   */
  catalog(id: string, version: string): PetCatalog { return this.catalogFor(LEGACY_PET_ID, id, version) }
  /**
   * Read the action catalog for the selected pet and appearance.
   * @param petId 宠物实例。
   * @param id 当前或候选形象。
   * @param version 版本。
   * @returns 该宠已准入的动作目录。
   */
  catalogFor(petId: PetId, id: string, version: string): PetCatalog {
    return projectCatalogForRuntime(this.runtime(petId), id, version)
  }
  /**
   * Record renderer readiness through the single-pet entry point.
   * @param session 发起互动的根会话；owner本地动作为null。
   * @param generation 当前Host代次。
   * @param greetingOptions 可选静默与心情状态。
   * @returns 载体就绪，不授予动作权限。
   */
  rendererReady(
    session: SessionId | null, generation: number,
    greetingOptions?: { silent?: boolean; moodLabel?: string; now?: Date; random?: () => number },
  ): PetView {
    return this.rendererReadyFor(LEGACY_PET_ID, session, generation, greetingOptions)
  }
  /**
   * Record readiness for the matching renderer generation.
   * @param petId 宠物实例。
   * @param session 原根会话或null。
   * @param generation 此宠代次。
   * @param greetingOptions 可选静默与心情状态。
   * @returns 该宠载体就绪状态。
   */
  rendererReadyFor(
    petId: PetId, session: SessionId | null, generation: number,
    greetingOptions?: { silent?: boolean; moodLabel?: string; now?: Date; random?: () => number },
  ): PetView {
    const id = parsePetId(petId), runtime = this.runtime(id)
    // 会话归属只影响输入路由；渲染载体就绪不再依赖任何持久绑定。
    if (session !== null) text(session, 128)
    if (generation !== runtime.generation || runtime.pending) throw new Error('pet: stale renderer generation or pending appearance')
    if (!runtime.appearance) throw new Error('pet: no confirmed appearance')
    runtime.ready = true; this.changedPet(runtime)
    return applyStartupGreetingIfEligible({
      view: this.runtimeView(runtime),
      petId: id,
      runtime,
      startupGreetedPets: this.startupGreetedPets,
      greetingCursorByPet: this.greetingCursorByPet,
      ...pickDefined({ greetingOptions }),
    })
  }
  /**
   * Retire a renderer through the single-pet entry point.
   * @param generation 断开的Host代次；旧回调不影响后继。
   * @returns 失效后状态；用户开关不因断线改写。
   */
  rendererDetached(generation: number): PetView {
    return this.rendererDetachedFor(LEGACY_PET_ID, generation)
  }
  /**
   * Retire the selected renderer generation and its receipts.
   * @param petId 宠物实例。
   * @param generation 断开的此宠代次。
   * @returns 该宠失效后视图。
   */
  rendererDetachedFor(petId: PetId, generation: number): PetView {
    const runtime = this.runtime(petId)
    if (generation === runtime.generation) {
      // writer已开始的事务仍拥有准入门；撤销公开候选也不能让旧形态在提交期间重新ready/play。
      if (runtime.pending?.phase === 'committing') runtime.pending.revoked = true
      else replacePending(runtime)
      this.invalidate(runtime); this.changedPet(runtime)
    }
    return this.runtimeView(runtime)
  }
  /**
   * Request an action through the single-pet playback entry point.
   * @param session 真实根会话。
   * @param name Name of the requested resource or action.
   * @param appearanceRevision Revision of the requested or previously displayed appearance.
   * @param commandId 工具调用或owner请求身份。
   * @returns The playback record accepted for the selected action.
   */
  play(session: SessionId, name: string, appearanceRevision: number, commandId: PetCommandId): PlaybackRecord {
    return this.playFor(LEGACY_PET_ID, session, name, appearanceRevision, commandId)
  }
  /**
   * Dispatch an action to the selected pet renderer.
   * @param petId 宠物实例。
   * @param session 原根会话。
   * @param name 动作。
   * @param appearanceRevision 形象修订。
   * @param commandId 请求身份。
   * @returns 此宠动作受理记录。
   */
  playFor(petId: PetId, session: SessionId, name: string, appearanceRevision: number, commandId: PetCommandId): PlaybackRecord {
    const id = parsePetId(petId), runtime = this.runtime(id)
    const record = dispatchRuntimePlayback({
      runtime, petId: id, session, name, appearanceRevision, commandId,
      work: this.workTracker.entries(), maxSnapshotBytes: this.limits.maxSnapshotBytes,
    })
    this.changedPet(runtime)
    return record
  }
  /**
   * Stop playback through the single-pet entry point.
   * @returns 只请求停止当前动作，实际结果须renderer报告。
   */
  stop(): PlaybackRecord | null { return this.stopFor(LEGACY_PET_ID) }
  /**
   * Stop the current action of the selected pet.
   * @param petId 宠物实例。
   * @returns 此宠的停止请求记录。
   */
  stopFor(petId: PetId): PlaybackRecord | null {
    const runtime = this.runtime(petId)
    if (runtime.command) runtime.playback.requestCancel(runtime.command, 'user-stop')
    this.changedPet(runtime)
    return this.runtimeView(runtime).command
  }
  /**
   * Record a playback receipt through the single-pet entry point.
   * @param receipt 完整身份的renderer报告。
   * @returns 接受或拒绝；旧代次不改当前状态。
   */
  report(receipt: PlaybackReport): PlaybackOutcome {
    return this.reportFor(LEGACY_PET_ID, receipt)
  }
  /**
   * Record a playback receipt for the selected pet and renderer generation.
   * @param petId 宠物实例。
   * @param receipt 完整渲染回执。
   * @returns 接受、重复或身份拒绝结论。
   */
  reportFor(petId: PetId, receipt: PlaybackReport): PlaybackOutcome {
    const id = parsePetId(petId), runtime = this.runtime(id)
    const result = reportRuntimePlayback(runtime, id, receipt)
    if (result === 'ok') this.changedPet(runtime)
    return result
  }
  /**
   * Wait for the matching desktop action receipt.
   * @param record 精确动作请求。
   * @param signal 取消时立即请求停止，仍由Store等待实际终态或有界预算。
   * @returns 真实回执或未确认状态，不伪报完成；官方工具层处理调用取消。
   */
  async waitForCommand(record: PlaybackRecord, signal: AbortSignal): Promise<PlaybackRecord> {
    if (this.needsPetRefresh(record.petId)) await this.refreshFromDisk(signal)
    const runtime = this.runtime(record.petId)
    const aborted = () => {
      runtime.playback.requestCancel(record, 'tool-cancelled')
      if (!this.disposed && this.runtimes.get(record.petId) === runtime) this.changedPet(runtime)
    }
    signal.addEventListener('abort', aborted, { once: true })
    try {
      if (signal.aborted) aborted()
      const result = await runtime.playback.waitFor(record, terminal, this.limits.actionWaitMs)
      return result?.record ?? { ...record }
    } finally { signal.removeEventListener('abort', aborted) }
  }
  /** 收回等待与内存，不伪造物理停止或提交候选形态。 */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.persistedStat = undefined
    this.workTracker.dispose()
    this.fileWatcher.stop()
    this.syncAbort.abort(new Error('pet store disposed'))
    for (const runtime of this.runtimes.values()) {
      this.whispers.clearWhisper(runtime, 'deferred')
      replacePending(runtime)
      runtime.playback.dispose()
      runtime.observers.clear()
    }
    this.runtimes.clear()
    this.observers.clear()
    this.whispers.dispose()
    this.chatState.dispose()
  }
}
