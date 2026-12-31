/** owner界面复用同一个Store；不提供任意磁盘或其他插件状态读取。 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import { brandString } from '@deepseek-ai/dsh-brand'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { LEGACY_PET_ID, parsePetId } from './collection.ts'
import { EphemeralChatFlightCoordinator } from './ephemeral-chat-flight.ts'
import type { PetFileOrganizer } from './file-organizer.ts'
import type { ProactiveEngine } from './proactive-engine.ts'
import {
  asAbortSignalLike, executeRecordGesture, executeRecordNoticeFeedback, executeRecordPetFeeding,
  executeRecordPetGesture, executeSetProactiveSettings, projectPetInteraction, readCompanionPosture,
  readProactiveSettingsView, type PetInteractionDeps, type RecentInteractionEntry,
} from './remote-interactions.ts'
import {
  createFallbackPetOrganizer, executeListOrganizedEntries, executeOpenOrganizedEntry,
  executeOrganizeFiles, executePreviewOrganizeFiles, executePreviewOrganizePlan,
  executeQueryBalance, executeRefileOrganizedEntry, executeUndoOrganizedEntry,
} from './remote-organizer-balance.ts'
import { executePetRichInput } from './remote-rich-input.ts'
import {
  buildDailyBriefing, createReminderSpeechStream, synthesizeReminderAudio, transcribePetSpeech,
} from './remote-todos-briefing.ts'
import {
  attachRemoteMemoryTombstoneSync, createWatchChatRepliesStream, createWatchPetStream,
  createWatchPetsStream, createWatchViewStream, createWatchWhisperStream,
  executeRequestAutomaticWhisper, executeSendInput, executeStartWhisper, resolveLiveRootAgent,
  waitChannelChange, warmupTodoCache, type PetWhisperRemoteDeps,
} from './remote-whisper-stream.ts'
import { listLiveRootAgents } from './runtime-helpers.ts'
import { text as validateText } from './state.ts'
import { PET_OWNER_SESSION, type PetStore } from './store.ts'
import type { TodoReminderLeases } from './todo-reminder-lease.ts'
import type { TodoStore } from './todo-store.ts'
import type {
  DailyBriefingItem, FileOrganizePreviewPlan, NormalizedOrganizeUserRules, PetAsset, PetBalanceResult,
  PetCatalog, PetChatReplyView, PetCollectionView, PetCommandId, PetCustomAppearance, PetId, PetImportFile,
  PetOrganizeBatchResult, PetOrganizedEntry, PetOrganizePreviewItem, PetOrganizeUserRules, PetPlaybackReceipt,
  PetUpdate, PetVibePreset, PetView, PetWhisperView, PlaybackOutcome, PlaybackRecord, ReminderLease,
  ReminderVersion, TodoPatch, TodoRecord,
} from './types.ts'

export { readCompanionPosture }
declare module '@deepseek-ai/cordis' { interface Context { avenloPetUi: PetUiRemote } }
declare module '@deepseek-ai/dsh-llm' { interface MessageSourceMap { 'avenlo-pet': { kind: 'avenlo-pet'; sessionId: SessionId; requestId: string } } }
declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** Optimistic pet or collection revision does not match persisted state. */
    'pet/revision-conflict': Record<string, never>
  }
}

/** 原根Session的桌宠owner控制面，非用户输入明确标注avenlo-pet来源。 */
export class PetUiRemote extends TypertRemoteService {
  private version = 0
  private collectionVersion = 0
  private whisperVersion = 0
  private readonly observers = new Set<() => void>()
  private readonly inputs = new Map<string, { sessionId: SessionId; text: string }>()
  private readonly whispers = new Map<string, { petId: PetId; sessionId: SessionId; imageName: string | undefined }>()
  private readonly recentInteractions = new Map<string, RecentInteractionEntry>()
  private readonly ephemeralFlight: EphemeralChatFlightCoordinator
  private fallbackOrganizer: PetFileOrganizer | undefined

  constructor(
    ctx: Context, private readonly store: PetStore, private readonly lifetime: AbortSignal,
    private readonly todos: TodoStore, private readonly reminderLeases?: TodoReminderLeases,
    private readonly proactiveEngine?: ProactiveEngine, private readonly organizer?: PetFileOrganizer,
    private readonly onDesktopInteractionChanged?: () => void,
  ) {
    super(ctx, 'avenloPetUi', { namespace: 'avenloPet' })
    this.ephemeralFlight = new EphemeralChatFlightCoordinator({
      store, todos, proactiveEngine,
      resolvePetId: rawPetId => this.defaultPetId(rawPetId),
      readRecentInteraction: petKey => this.recentInteractions.get(petKey),
    })
    warmupTodoCache(ctx, todos, lifetime)
    ctx.effect(() => store.subscribe((kind) => {
      if (kind !== 'whisper') this.version++
      if (kind === 'persisted' || kind === 'runtime') this.collectionVersion++
      if (kind !== 'work') this.whisperVersion++
      for (const notify of this.observers) notify()
    }))
    attachRemoteMemoryTombstoneSync(ctx, this.ephemeralFlight)
    ctx.effect(() => () => {
      this.ephemeralFlight.dispose(); this.fallbackOrganizer?.close(); this.fallbackOrganizer = undefined
    })
  }
  private resolveOrganizer(): PetFileOrganizer {
    if (this.organizer !== undefined) return this.organizer
    this.fallbackOrganizer ??= createFallbackPetOrganizer(this.ctx)
    return this.fallbackOrganizer
  }
  private owner(signal: AbortSignal): AbortSignal {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('pet: 仅拥有者owner界面可操作桌宠')
    const combined = AbortSignal.any([signal, this.lifetime]); combined.throwIfAborted()
    return combined
  }
  private requireLeases(): TodoReminderLeases {
    if (!this.reminderLeases) throw new Error('pet: reminder lease unavailable')
    return this.reminderLeases
  }
  private root(sessionId: SessionId): Agent {
    const agents = this.ctx.get('agents'), agent = listLiveRootAgents(agents).find(row => row.session.id === sessionId)
    if (!agent || agents?.get(agent.id) !== agent) throw new Error('pet: live root session required')
    return agent
  }
  private resolveRoot(sessionId: SessionId, signal: AbortSignal): Promise<Agent> {
    return resolveLiveRootAgent(this.ctx, sessionId, signal, sid => this.root(sid))
  }
  private defaultPetId(rawPetId?: string): PetId {
    if (rawPetId !== undefined && rawPetId.trim().length > 0) return parsePetId(rawPetId.trim())
    const pets = this.store.cachedCollectionView().pets
    if (pets.some(item => item.petId === LEGACY_PET_ID)) return LEGACY_PET_ID
    return pets[0]?.petId ?? LEGACY_PET_ID
  }
  private interactionDeps(): PetInteractionDeps {
    return {
      ctx: this.ctx, store: this.store, proactiveEngine: this.proactiveEngine,
      recentInteractions: this.recentInteractions, defaultPetId: raw => this.defaultPetId(raw),
    }
  }
  private whisperDeps(): PetWhisperRemoteDeps {
    return {
      ctx: this.ctx, store: this.store, todos: this.todos, lifetime: this.lifetime, whispers: this.whispers,
      root: sid => this.root(sid), resolveRoot: (sid, sig) => this.resolveRoot(sid, sig),
    }
  }
  /** 读取拥有者的个人待办。
   * @param signal 当前界面请求取消信号。
   * @returns 当前待办快照。 */
  @Remote
  async listTodos(signal: AbortSignal): Promise<TodoRecord[]> { const c = this.owner(signal); return this.todos.list(c) }
  /** 汇总当前桌宠待办、搭子约定与记忆约定的每日简报条目。
   * @param request - 可选会话过滤标识与最大条目数上限。
   * @param signal - 当前界面请求取消信号。
   * @returns 统一排序后的只读每日简报条目列表。 */
  @Remote
  async getDailyBriefing(
    request: { readonly sessionId?: string; readonly maxItems?: number } | undefined, signal: AbortSignal,
  ): Promise<readonly DailyBriefingItem[]> { const c = this.owner(signal); return buildDailyBriefing(this.ctx, this.todos, request, c) }
  /** 新建个人待办。
   * @param input 正文与可选到期时间。
   * @param signal 当前界面请求取消信号。
   * @returns 新建的待办。 */
  @Remote
  async addTodo(input: { text: string; dueAt: number | null }, signal: AbortSignal): Promise<TodoRecord> {
    const c = this.owner(signal); return this.todos.create(input, c)
  }
  /** 更新个人待办。
   * @param id 待办身份。
   * @param patch 正文、期限或完成状态变更。
   * @param expectedUpdatedAt 界面持有的版本。
   * @param signal 当前界面请求取消信号。
   * @returns 更新后的待办；不存在或版本不符时为 null。 */
  @Remote
  async updateTodo(id: string, patch: TodoPatch, expectedUpdatedAt: number, signal: AbortSignal): Promise<TodoRecord | null> {
    const c = this.owner(signal); return this.todos.update(id, patch, expectedUpdatedAt, c)
  }
  /** 删除个人待办。
   * @param id 待办身份。
   * @param expectedUpdatedAt 界面持有的版本。
   * @param signal 当前界面请求取消信号。
   * @returns 删除数量。 */
  @Remote
  async removeTodo(id: string, expectedUpdatedAt: number, signal: AbortSignal): Promise<number> {
    const c = this.owner(signal); return this.todos.remove(id, expectedUpdatedAt, c)
  }
  /** 争抢当前版本的有限期提醒租约。
   * @param version - 待办身份与版本。
   * @param durationMs - 租约时长。
   * @param signal - 当前界面请求取消信号。
   * @returns 租约；已有其他租约时为 null。 */
  @Remote
  async acquireTodoReminder(version: ReminderVersion, durationMs: number, signal: AbortSignal): Promise<ReminderLease | null> {
    const c = this.owner(signal); return this.requireLeases().acquire(version, durationMs, c)
  }
  /** 展示前复核租约与待办版本。
   * @param lease 租约。
   * @param signal 当前界面请求取消信号。
   * @returns 租约与待办版本是否仍然有效。 */
  @Remote
  async validateTodoReminder(lease: ReminderLease, signal: AbortSignal): Promise<boolean> {
    const c = this.owner(signal); return this.requireLeases().validate(lease, c)
  }
  /** 仅在实际显示后确认，并持锁重验待办版本。
   * @param lease 租约。
   * @param signal 当前界面请求取消信号。
   * @returns 是否确认成功。 */
  @Remote
  async confirmTodoReminder(lease: ReminderLease, signal: AbortSignal): Promise<boolean> {
    const c = this.owner(signal); return this.requireLeases().confirm(lease, c)
  }
  /** 取消或失败后释放租约。
   * @param lease 租约。
   * @param signal 当前界面请求取消信号。
   * @returns 是否释放成功。 */
  @Remote
  async releaseTodoReminder(lease: ReminderLease, signal: AbortSignal): Promise<boolean> {
    const c = this.owner(signal); return this.requireLeases().release(lease, c)
  }
  /** 合成任意宠物播报文本，返回 24 kHz 单声道 PCM16 的 base64。
   * @param text 播报正文。
   * @param signal 当前界面请求取消信号。
   * @returns base64 编码的 PCM16。 */
  @Remote
  async synthesizeSpeech(text: string, signal: AbortSignal): Promise<string> {
    const c = this.owner(signal); return synthesizeReminderAudio(this.ctx, text, c)
  }
  /** 流式合成宠物播报音频，逐块推送 24 kHz 单声道 PCM16 的 base64 编码分片以降低首音延迟。
   * @param text 播报正文。
   * @param signal 当前界面请求取消信号。
   * @returns 偶数长度对齐的 base64 编码 PCM16 分片流。 */
  @Remote({ mode: 'stream' })
  synthesizeSpeechStream(text: string, signal: AbortSignal): AsyncIterable<string> {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('pet: 仅拥有者owner界面可操作桌宠')
    const c = this.owner(signal); return createReminderSpeechStream(this.ctx, text, c)
  }
  /** 使用已配置的语音合成提醒，返回 24 kHz 单声道 PCM16 的 base64。
   * @param text 提醒正文。
   * @param signal 当前界面请求取消信号。
   * @returns base64 编码的 PCM16。 */
  @Remote
  async synthesizeTodoReminder(text: string, signal: AbortSignal): Promise<string> {
    const c = this.owner(signal); return synthesizeReminderAudio(this.ctx, text, c)
  }
  /** 单句转写桌宠轻量对讲音频（16 kHz 单声道 PCM16 base64 -> 文本），不开启实时电话或新建会话。
   * @param pcm16Base64 - 客户端采样的 16 kHz 单声道 PCM16 base64 字符串。
   * @param signal - 请求取消信号。
   * @returns 识别后的纯净文本（未检测到语音时为空串）。 */
  @Remote
  async transcribeSpeech(pcm16Base64: string, signal: AbortSignal): Promise<string> {
    const c = this.owner(signal); return transcribePetSpeech(this.ctx, pcm16Base64, c)
  }
  /** 查询默认模型服务商的账户余额；仅owner界面可用。
   * @param signal 查询取消。
   * @returns 默认模型服务商的余额或明确不可用原因。 */
  @Remote
  async queryBalance(signal: AbortSignal): Promise<PetBalanceResult> {
    const c = this.owner(signal); return executeQueryBalance(this.ctx, c)
  }
  /** 订阅Store变更，持续推送当前原始PetView。
   * @param signal 流与插件卸载取消。
   * @returns 首帧及每次Store变更后的原始PetView，非平面读取。 */
  @Remote({ mode: 'stream' })
  watch(signal: AbortSignal): AsyncIterable<PetView> {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('pet: 仅拥有者owner界面可操作桌宠')
    const c = this.owner(signal); return createWatchViewStream(this.store, this.observers, () => this.version, c)
  }
  /** 订阅Store变更，持续推送拥有者可见的多宠集合视图。
   * @param signal 流与插件卸载取消。
   * @returns 拥有者可见的多宠摘要及集合修订。 */
  @Remote({ mode: 'stream' })
  watchPets(signal: AbortSignal): AsyncIterable<PetCollectionView> {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('pet: 仅拥有者owner界面可操作桌宠')
    const c = this.owner(signal); return createWatchPetsStream(this.store, this.observers, () => this.collectionVersion, c)
  }
  /** 订阅指定宠物的独立视图流，删除后保持到客户端关闭。
   * @param petId 目标宠物。
   * @param signal 流与插件卸载取消。
   * @returns 该宠的独立当前视图。 */
  @Remote({ mode: 'stream' })
  watchPet(petId: string, signal: AbortSignal): AsyncIterable<PetView> {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('pet: 仅拥有者owner界面可操作桌宠')
    const c = this.owner(signal); return createWatchPetStream(this.store, brandString<PetId>(petId), c)
  }
  /** 持续推送此宠已归因的短句；推送不代表已显示。
   * @param petId 目标宠物。
   * @param signal 流与插件卸载取消。
   * @returns 此宠已归因的短句；不表示已显示。 */
  @Remote({ mode: 'stream' })
  watchWhisper(petId: string, signal: AbortSignal): AsyncIterable<PetWhisperView | null> {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('pet: 仅拥有者owner界面可操作桌宠')
    const c = this.owner(signal)
    return createWatchWhisperStream(
      this.store, parsePetId(petId), () => this.whisperVersion,
      (seen, sig) => waitChannelChange(this.observers, () => this.whisperVersion, seen, sig), c,
    )
  }
  /** 持续推送桌宠快捷聊天完成后的精简回复摘要（仅限 `source.kind === 'avenlo-pet'`）。
   * @param signal 流与插件卸载取消。
   * @returns 每次快捷聊天轮次正常结束后的精简回复视图。 */
  @Remote({ mode: 'stream' })
  watchChatReplies(signal: AbortSignal): AsyncIterable<PetChatReplyView> {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('pet: 仅拥有者owner界面可操作桌宠')
    const c = this.owner(signal); return createWatchChatRepliesStream(this.store, c)
  }
  /** 解析原根会话后，发起不会写入会话的临时短句生成。
   * @param petId 目标宠物。
   * @param sessionId 当前原根会话。
   * @param requestId 本次触发身份。
   * @param imageName 可选的内置图片名称。
   * @param signal 入队前取消。
   * @returns 请求受理回执；不代表已生成或已展示。 */
  @Remote
  async requestWhisper(
    petId: string, sessionId: SessionId, requestId: string, imageName: string | undefined, signal: AbortSignal,
  ): Promise<{ queued: true; requestId: string }> {
    const c = this.owner(signal); return executeStartWhisper(this.whisperDeps(), petId, sessionId, requestId, imageName, c)
  }
  /** 自动触发要求共享配置允许且取得同机唯一租约，静默状态在生成和发布前复查。
   * @param petId 目标桌宠身份。
   * @param sessionId 原属主会话。
   * @param requestId 本次触发身份。
   * @param signal 入队前取消。
   * @returns 请求受理回执；不代表已生成或已展示。 */
  @Remote
  async requestAutomaticWhisper(
    petId: string, sessionId: SessionId, requestId: string, signal: AbortSignal,
  ): Promise<{ queued: true; requestId: string }> {
    const c = this.owner(signal); return executeRequestAutomaticWhisper(this.whisperDeps(), petId, sessionId, requestId, c)
  }
  /** 撤销尚未生效的短句请求。
   * @param petId 目标宠物。
   * @param requestId 待撤销的触发身份。
   * @param signal 请求取消。
   * @returns 是否撤销了尚有效的请求。 */
  @Remote
  cancelWhisper(petId: string, requestId: string, signal: AbortSignal): boolean {
    this.owner(signal); validateText(requestId); return this.store.cancelWhisperFor(parsePetId(petId), requestId)
  }
  /** 按模板新建宠物，并校验集合修订。
   * @param templatePetId 复制偏好的现有宠物。
   * @param name 新宠名称。
   * @param expectedRevision 集合修订。
   * @param signal 请求取消。
   * @returns 新宠身份和最新集合。 */
  @Remote
  async addPet(
    templatePetId: string, name: string, expectedRevision: number, signal: AbortSignal,
  ): Promise<{ petId: PetId; collection: PetCollectionView }> {
    const c = this.owner(signal); return this.store.addPet(brandString<PetId>(templatePetId), name, expectedRevision, c)
  }
  /** 按集合修订删除宠物；共享素材保留。
   * @param petId 需删除的宠物身份。
   * @param expectedRevision 集合修订。
   * @param signal 请求取消。
   * @returns 最新集合；不删除共享素材。 */
  @Remote
  async removePet(petId: string, expectedRevision: number, signal: AbortSignal): Promise<PetCollectionView> {
    const c = this.owner(signal); return this.store.removePet(brandString<PetId>(petId), expectedRevision, c)
  }
  /** 按该宠修订提交用户设定。
   * @param petId 目标宠物。
   * @param update 用户设定。
   * @param expectedRevision 该宠修订。
   * @param signal 请求取消。
   * @returns 该宠最新视图。 */
  @Remote
  async configurePet(petId: string, update: PetUpdate, expectedRevision: number, signal: AbortSignal): Promise<PetView> {
    const c = this.owner(signal); const { boundSessionId: _legacy, ...rest } = update
    return this.store.configureFor(brandString<PetId>(petId), rest, expectedRevision, c)
  }
  /** 为该宠导入素材清单与文件，返回待确认形象。
   * @param petId 目标宠物。
   * @param manifestJson 素材清单。
   * @param files 素材文件。
   * @param expectedRevision 该宠修订。
   * @param signal 请求取消。
   * @returns 待确认形象。 */
  @Remote
  async importPetAppearance(
    petId: string, manifestJson: string, files: PetImportFile[], expectedRevision: number, signal: AbortSignal,
  ): Promise<PetView> {
    const c = this.owner(signal); return this.store.importAppearanceFor(brandString<PetId>(petId), manifestJson, files, expectedRevision, c)
  }
  /** 用户主动选择随包提供的原版形象；需完成桌面准备确认。
   * @param petId 目标宠物。
   * @param expectedRevision 该宠修订。
   * @param signal 请求取消。
   * @returns 待确认的内置形象视图。 */
  @Remote
  async importBuiltinPetAppearance(petId: string, expectedRevision: number, signal: AbortSignal): Promise<PetView> {
    const c = this.owner(signal); return this.store.importBuiltinPetAppearance(brandString<PetId>(petId), expectedRevision, c)
  }
  /** 读取拥有者已安装的自定义形象库。
   * @param signal 请求取消。
   * @returns 已安装版本标识、容量及占用状态，不返回磁盘路径。 */
  @Remote
  async listCustomAppearances(signal: AbortSignal): Promise<PetCustomAppearance[]> {
    const c = this.owner(signal); return this.store.listCustomAppearances(c)
  }
  /** 用户明确删除一个自定义版本。Host 在集合写锁下核对所有引用。
   * @param id 安装形象身份。
   * @param version 精确版本。
   * @param signal 文件移出前有效的取消信号。 */
  @Remote
  async removeCustomAppearance(id: string, version: string, signal: AbortSignal): Promise<void> {
    const c = this.owner(signal); await this.store.removeCustomAppearance(id, version, c)
  }
  /** 读取指定宠已准入形象的动作目录。
   * @param petId 目标宠物。
   * @param appearanceId 已准入形象。
   * @param version 版本。
   * @param signal 请求取消。
   * @returns 动作目录。 */
  @Remote
  catalogPet(petId: string, appearanceId: string, version: string, signal: AbortSignal): PetCatalog {
    this.owner(signal); return this.store.catalogFor(brandString<PetId>(petId), appearanceId, version)
  }
  /** 读取指定宠已准入形象的单个素材。
   * @param petId 目标宠物。
   * @param appearanceId 已准入形象。
   * @param version 版本。
   * @param name 动作名称。
   * @param signal 请求取消。
   * @returns 素材。 */
  @Remote
  async assetPet(petId: string, appearanceId: string, version: string, name: string, signal: AbortSignal): Promise<PetAsset> {
    const c = this.owner(signal); return this.store.assetFor(brandString<PetId>(petId), appearanceId, version, name, c)
  }
  /** 提交该宠候选形象的实际解码结论。
   * @param petId 目标宠物。
   * @param requestId 候选身份。
   * @param success 实际解码结果。
   * @param reason 失败原因。
   * @param signal 请求取消。
   * @returns 最新视图。 */
  @Remote
  async confirmPetAppearance(petId: string, requestId: string, success: boolean, reason: string, signal: AbortSignal): Promise<PetView> {
    const c = this.owner(signal); return this.store.confirmAppearanceFor(brandString<PetId>(petId), requestId, success, reason, c)
  }
  /** 登记该宠renderer代次就绪状态。
   * @param petId 目标宠物。
   * @param sessionId 绑定Session。
   * @param generation 窗口代次。
   * @param signal 请求取消。
   * @returns 就绪状态。 */
  @Remote
  rendererPetReady(petId: string, sessionId: SessionId | null, generation: number, signal: AbortSignal): PetView {
    this.owner(signal)
    return this.store.rendererReadyFor(
      brandString<PetId>(petId), sessionId, generation,
      readCompanionPosture(this.ctx, sessionId === null ? undefined : String(sessionId)),
    )
  }
  /** 登记该宠renderer代次断开，返回最新视图。
   * @param petId 目标宠物。
   * @param generation 窗口代次。
   * @param signal 请求取消。
   * @returns 最新视图。 */
  @Remote
  async rendererPetDetached(petId: string, generation: number, signal: AbortSignal): Promise<PetView | null> {
    const c = this.owner(signal); return this.store.detachPetRenderer(parsePetId(petId), generation, c)
  }
  /** 核对该宠动作回执身份并返回受理结论。
   * @param petId 目标宠物。
   * @param receipt 动作回执。
   * @param signal 请求取消。
   * @returns 身份核对结果。 */
  @Remote
  reportPet(petId: string, receipt: PetPlaybackReceipt, signal: AbortSignal): PlaybackOutcome {
    this.owner(signal); return this.store.reportFor(brandString<PetId>(petId), receipt)
  }
  /** Forward a performed sleep or wake gesture to the companion's own simulated state.
   * @param petId - Pet whose renderer performed the explicit user gesture.
   * @param sessionId - Exact selected live root when the gesture was made, or `null` when no root session is open.
   * @param generation - Ready renderer generation.
   * @param interactionId - Positive per-renderer monotonic sequence, retained on retry.
   * @param sleeping - True for successful sleep, false for successful wake.
   * @param signal - Cancellation before the companion commits its state.
   * @returns Whether the companion accepted the current interaction. */
  @Remote
  async recordPetSleep(
    petId: string, sessionId: SessionId | null, generation: number, interactionId: number, sleeping: boolean, signal: AbortSignal,
  ): Promise<boolean> {
    const c = this.owner(signal)
    return projectPetInteraction(
      this.interactionDeps(), petId, sessionId, generation, c, sleeping ? 'sleep' : 'wake', { sleepOrdinal: interactionId },
    )
  }
  /** Forward an explicit tactile gesture with monotonic per-renderer deduplication.
   * @param petId - Pet whose renderer recognized the tactile gesture.
   * @param sessionId - Exact selected live root when the gesture was made, or `null` when no root session is open.
   * @param generation - Ready renderer generation.
   * @param gestureId - Positive per-renderer monotonic gesture sequence.
   * @param kind - Tactile gesture kind (`'petting' | 'poke' | 'tickle' | 'soothe' | 'tail-slap' | 'sulking'`).
   * @param signal - Cancellation before the companion commits its state.
   * @returns Whether the companion accepted this gesture. */
  @Remote
  async recordPetGesture(
    petId: string, sessionId: SessionId | null, generation: number, gestureId: number,
    kind: 'petting' | 'poke' | 'tickle' | 'soothe' | 'tail-slap' | 'sulking', signal: AbortSignal,
  ): Promise<boolean> {
    const c = this.owner(signal); return executeRecordPetGesture(this.interactionDeps(), petId, sessionId, generation, gestureId, kind, c)
  }
  /** Record a tactile or transient pet gesture (`petting` / `poke` / `tickle` / `soothe` / `tail-slap` / `sulking`) from owner UI.
   * @param request - Optional `petId`/`sessionId` and explicit gesture kind.
   * @param signal - Request cancellation signal.
   * @returns `true` when the gesture was recorded locally or accepted by `avenloCompanion`. */
  @Remote
  async recordGesture(
    request: { petId?: string; sessionId?: SessionId | null; gesture: 'petting' | 'poke' | 'tickle' | 'soothe' | 'tail-slap' | 'sulking' },
    signal: AbortSignal,
  ): Promise<boolean> { const c = this.owner(signal); return executeRecordGesture(this.interactionDeps(), request, c) }
  /** Forward a completed owner-requested feeding clip OR an immediate `{ petId?, treat? }` meal/drink/token treat.
   * @param petId - Target pet identifier string (legacy 5-arg form) or `{ petId?, treat? }` object.
   * @param sessionId - Optional live root Session (legacy positional form).
   * @param generation - Optional ready renderer generation (legacy positional form).
   * @param playbackId - Optional ended playback identifier (legacy positional form).
   * @param signal - Cancellation signal before the companion commits its state.
   * @returns Whether the feeding or hydration treat was accepted. */
  @Remote
  async recordPetFeeding(
    petId: string | { petId?: string; sessionId?: SessionId | null; generation?: number; playbackId?: string; treat?: 'meal' | 'drink' | 'token' },
    sessionId?: SessionId | null, generation?: number, playbackId?: string, signal?: AbortSignal,
  ): Promise<boolean> {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('pet: 仅拥有者owner界面可操作桌宠')
    const directSecondSignal = asAbortSignalLike(sessionId)
    const c = this.owner(signal ?? directSecondSignal ?? this.ctx.invocation.signal)
    return executeRecordPetFeeding(this.interactionDeps(), petId, sessionId, directSecondSignal, generation, playbackId, c)
  }
  /** Read the authoritative persisted proactive chat preset, opt-in state, ambient sight flag, and daily usage.
   * @param request - Optional `{ petId }` selector (defaults to legacy or first available pet).
   * @param signal - Request cancellation signal.
   * @returns Persisted proactive settings and usage counters. */
  @Remote
  getProactiveSettings(request: { petId?: string }, signal: AbortSignal): {
    enabled: boolean
    vibePreset: PetVibePreset
    ambientSightEnabled: boolean
    voiceEnabled: boolean
    voiceHotkey: string
    desktopWatchEnabled: boolean
    warehouseDir: string
    organizeRules: NormalizedOrganizeUserRules
    edgePeekEnabled: boolean
    windowSupervisorEnabled: boolean
    dailyTurnsUsed: number
    dailyTokensUsed: number
    dailyMaxTurns: number
    dailyMaxTokens: number
  } {
    this.owner(signal)
    return readProactiveSettingsView(this.ctx, this.store, this.proactiveEngine, raw => this.defaultPetId(raw), request.petId)
  }
  /** Update proactive chat preset, opt-in flag, ceilings, voice settings, and ambient sight toggle.
   * @param request - Desired proactive chat settings patch.
   * @param signal - Request cancellation signal.
   * @returns Updated proactive state and daily usage counters. */
  @Remote
  async setProactiveSettings(
    request: {
      petId?: string
      enabled?: boolean
      vibePreset?: PetVibePreset
      ambientSightEnabled?: boolean
      voiceEnabled?: boolean
      voiceHotkey?: string
      dailyMaxTurns?: number
      dailyMaxTokens?: number
      desktopWatchEnabled?: boolean
      warehouseDir?: string
      organizeRules?: PetOrganizeUserRules
      edgePeekEnabled?: boolean
      windowSupervisorEnabled?: boolean
    },
    signal: AbortSignal,
  ): Promise<{
    ok: boolean
    enabled: boolean
    vibePreset: PetVibePreset
    ambientSightEnabled: boolean
    voiceEnabled: boolean
    voiceHotkey: string
    desktopWatchEnabled: boolean
    warehouseDir: string
    organizeRules: NormalizedOrganizeUserRules
    edgePeekEnabled: boolean
    windowSupervisorEnabled: boolean
    dailyTurnsUsed: number
    dailyTokensUsed: number
    dailyMaxTurns: number
    dailyMaxTokens: number
  }> {
    const c = this.owner(signal)
    return executeSetProactiveSettings({
      ctx: this.ctx, store: this.store, proactiveEngine: this.proactiveEngine,
      defaultPetId: raw => this.defaultPetId(raw), onDesktopInteractionChanged: this.onDesktopInteractionChanged,
    }, request, c)
  }
  /** Record user feedback on a desktop proactive bubble so cooldown calibration and `AttentionGate` self-adjust.
   * @param request - Observed feedback outcome (`replied` / `dismissed` / `ignored` / `silenced_after`) and optional `noticeId` / `kind`.
   * @param signal - Owner invocation cancellation signal.
   * @returns Updated calibration snapshot, or `{ ok: false }` when the proactive engine is absent. */
  @Remote
  recordNoticeFeedback(
    request: { outcome: 'replied' | 'dismissed' | 'ignored' | 'silenced_after'; noticeId?: string; kind?: string },
    signal: AbortSignal,
  ): { ok: boolean; kind?: string; cooldownMultiplier?: number; consecutiveNegative?: number } {
    this.owner(signal); return executeRecordNoticeFeedback(this.store, this.proactiveEngine, request)
  }
  /** Validate and deliver dropped files, inline images, or rich text to a live root Session (`ask`) or knowledge base (`kb`).
   * @param request - Target `sessionId`, local file `paths`, `inlineImages`, `inlineText`, and delivery `mode`.
   * @param signal - Request cancellation signal.
   * @returns Delivery status receipt `{ ok, mode, error?, warning? }`. */
  @Remote
  async sendRichInput(
    request: {
      petId?: string
      sessionId: string
      paths?: readonly string[]
      inlineImages?: readonly { name: string; mime: string; dataBase64: string }[]
      inlineText?: string
      mode?: 'ask' | 'kb'
    },
    signal: AbortSignal,
  ): Promise<{ ok: boolean; mode: 'ask' | 'kb'; error?: string; warning?: string }> {
    const c = this.owner(signal)
    return executePetRichInput({
      ctx: this.ctx, store: this.store, proactiveEngine: this.proactiveEngine,
      resolveRoot: (sessionId, rootSignal) => this.resolveRoot(sessionId, rootSignal), getRoot: sessionId => this.root(sessionId),
    }, request, c)
  }
  /** Organize dropped or newly discovered local files into semantic folders with reversible `node:sqlite` ledger tracking.
   * @param request - Target pet identifier, absolute local file paths, and optional custom warehouse folder or organizer rules override.
   * @param signal - Request cancellation signal.
   * @returns Batch organization result containing moved ledger entries and per-file failure reasons. */
  @Remote
  async organizeFiles(
    request: { petId?: string; paths: readonly string[]; warehouseDir?: string; rules?: PetOrganizeUserRules }, signal: AbortSignal,
  ): Promise<PetOrganizeBatchResult> {
    const c = this.owner(signal)
    return executeOrganizeFiles(this.resolveOrganizer(), this.store, raw => this.defaultPetId(raw), request, c)
  }
  /** Preview planned file organization moves and skips without creating folders, opening SQLite, or mutating disk.
   * @param request - Target pet identifier, candidate absolute local file paths (max 200), and optional warehouse/rule overrides.
   * @param signal - Request cancellation signal.
   * @returns Read-only list of discriminated dry-run preview outcomes (`move` or `skip`). */
  @Remote
  async previewOrganizeFiles(
    request: { petId?: string; paths: readonly string[]; warehouseDir?: string; rules?: PetOrganizeUserRules }, signal: AbortSignal,
  ): Promise<readonly PetOrganizePreviewItem[]> {
    const c = this.owner(signal)
    return executePreviewOrganizeFiles(this.resolveOrganizer(), this.store, raw => this.defaultPetId(raw), request, c)
  }
  /** Build a structured R1 exact-undo preview plan without creating folders or moving files on disk.
   * @param request - Target pet identifier, candidate absolute paths, and optional warehouse or rule overrides.
   * @param signal - Request cancellation signal.
   * @returns Structured dry-run file organization preview plan. */
  @Remote
  async previewOrganizePlan(
    request: { petId?: string; paths: readonly string[]; warehouseDir?: string; rules?: PetOrganizeUserRules }, signal: AbortSignal,
  ): Promise<FileOrganizePreviewPlan> {
    const c = this.owner(signal)
    return executePreviewOrganizePlan(this.resolveOrganizer(), this.store, raw => this.defaultPetId(raw), request, c)
  }
  /** Move an organized ledger entry to another category folder without losing the original source path.
   * @param request - Ledger entry identifier, target category, and optional pet/warehouse overrides.
   * @param signal - Request cancellation signal.
   * @returns Outcome envelope with updated ledger entry or sanitized error message. */
  @Remote
  async refileOrganizedEntry(
    request: { petId?: string; entryId: string; category: string; warehouseDir?: string }, signal: AbortSignal,
  ): Promise<{ ok: boolean; entry?: PetOrganizedEntry; error?: string }> {
    const c = this.owner(signal)
    return executeRefileOrganizedEntry(this.resolveOrganizer(), this.store, raw => this.defaultPetId(raw), request, c)
  }
  /** Revert an organized file back to its original path (or safe non-overwriting sibling name).
   * @param request - Ledger entry identifier to restore.
   * @param signal - Request cancellation signal.
   * @returns Outcome envelope with reverted ledger entry or sanitized error message. */
  @Remote
  async undoOrganizedEntry(
    request: { entryId: string }, signal: AbortSignal,
  ): Promise<{ ok: boolean; entry?: PetOrganizedEntry; error?: string }> {
    const c = this.owner(signal); return executeUndoOrganizedEntry(this.resolveOrganizer(), request.entryId, c)
  }
  /** Open the organized file's location in the OS file explorer (Windows `explorer.exe /select`).
   * @param request - Ledger entry identifier to reveal.
   * @param signal - Request cancellation signal.
   * @returns Outcome envelope with located ledger entry or sanitized error message. */
  @Remote
  async openOrganizedEntry(
    request: { entryId: string }, signal: AbortSignal,
  ): Promise<{ ok: boolean; entry?: PetOrganizedEntry; error?: string }> {
    const c = this.owner(signal); return executeOpenOrganizedEntry(this.resolveOrganizer(), request.entryId, c)
  }
  /** Return all built-in warehouse organization category names.
   * @param signal - Request cancellation signal.
   * @returns Read-only list of built-in category labels. */
  @Remote
  listOrganizeCategories(signal: AbortSignal): readonly string[] {
    this.owner(signal); return this.resolveOrganizer().listCategories()
  }
  /** Query organized file ledger entries newest-first without creating or mutating SQLite or disk state.
   * @param request - Optional filter criteria (`limit` clamped to `1..200`, `status`, and `category`).
   * @param signal - Request cancellation signal.
   * @returns Read-only newest-first list of matching organized ledger entries. */
  @Remote
  async listOrganizedEntries(
    request: { limit?: number; status?: 'moved' | 'undone' | 'all'; category?: string } | undefined, signal: AbortSignal,
  ): Promise<readonly PetOrganizedEntry[]> {
    const c = this.owner(signal); return executeListOrganizedEntries(this.resolveOrganizer(), request, c)
  }
  /** 以owner会话受理该宠动作请求，返回动作记录。
   * @param petId 目标宠物。
   * @param name 动作名称。
   * @param appearanceRevision 形象修订。
   * @param signal 请求取消。
   * @returns 动作受理记录。 */
  @Remote
  playPet(petId: string, name: string, appearanceRevision: number, signal: AbortSignal): Promise<PlaybackRecord> {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('pet: 仅拥有者owner界面可操作桌宠')
    this.owner(signal)
    const cmdId = brandString<PetCommandId>(randomUUID())
    return Promise.resolve(this.store.playFor(brandString<PetId>(petId), PET_OWNER_SESSION, name, appearanceRevision, cmdId))
  }
  /** 请求停止该宠当前动作，返回停止记录。
   * @param petId 目标宠物。
   * @param signal 请求取消。
   * @returns 停止请求记录。 */
  @Remote
  stopPet(petId: string, signal: AbortSignal): PlaybackRecord | null {
    this.owner(signal); return this.store.stopFor(brandString<PetId>(petId))
  }
  /** 按CAS修订提交用户设定，返回提交或待确认状态。
   * @param update 用户设定。
   * @param expectedRevision CAS修订。
   * @param signal 提交前取消。
   * @returns 提交或待确认状态。 */
  @Remote
  async configure(update: PetUpdate, expectedRevision: number, signal: AbortSignal): Promise<PetView> {
    const c = this.owner(signal); const { boundSessionId: _legacy, ...rest } = update
    return this.store.configure(rest, expectedRevision, c)
  }
  /** 导入形象声明与素材，返回解码确认前的候选。
   * @param manifestJson 形象声明JSON。
   * @param files 受控相对路径素材。
   * @param expectedRevision CAS修订。
   * @param signal 提交前取消。
   * @returns 解码确认前的候选。 */
  @Remote
  async importAppearance(manifestJson: string, files: PetImportFile[], expectedRevision: number, signal: AbortSignal): Promise<PetView> {
    const c = this.owner(signal); return this.store.importAppearance(manifestJson, files, expectedRevision, c)
  }
  /** 读取指定形象的完整机械动作目录。
   * @param appearanceId 当前或候选形象。
   * @param version 版本。
   * @param signal 读取取消。
   * @returns 完整机械动作目录，仅供已认证owner界面调度。 */
  @Remote
  catalog(appearanceId: string, version: string, signal: AbortSignal): PetCatalog {
    this.owner(signal); return this.store.catalog(appearanceId, version)
  }
  /** 读取指定形象的单个素材。
   * @param appearanceId 当前或候选形象。
   * @param version 版本。
   * @param name 已准入动作名。
   * @param signal 读取取消。
   * @returns 单素材摘要与内容。 */
  @Remote
  async asset(appearanceId: string, version: string, name: string, signal: AbortSignal): Promise<PetAsset> {
    const c = this.owner(signal); return this.store.asset(appearanceId, version, name, c)
  }
  /** 提交renderer对候选形象的实际解码结论。
   * @param requestId 精确候选。
   * @param success renderer实际解码结论。
   * @param reason 失败原因。
   * @param signal 提交前取消。
   * @returns 有效形态状态。 */
  @Remote
  async confirmAppearance(requestId: string, success: boolean, reason: string, signal: AbortSignal): Promise<PetView> {
    const c = this.owner(signal); return this.store.confirmAppearance(requestId, success, reason, c)
  }
  /** 登记renderer对当前绑定会话的代次就绪状态。
   * @param sessionId 当前绑定身份；未绑定载体为null，不唤醒冷Agent。
   * @param generation Host代次。
   * @param signal 请求取消。
   * @returns 载体就绪状态；不授予动作权限。 */
  @Remote
  rendererReady(sessionId: SessionId | null, generation: number, signal: AbortSignal): PetView {
    this.owner(signal)
    return this.store.rendererReady(
      sessionId, generation, readCompanionPosture(this.ctx, sessionId === null ? undefined : String(sessionId)),
    )
  }
  /** 登记renderer代次断开，旧回调不影响后继。
   * @param generation 断开的Host代次。
   * @param signal 请求取消。
   * @returns 旧回调不会关闭后继。 */
  @Remote
  rendererDetached(generation: number, signal: AbortSignal): PetView {
    this.owner(signal); return this.store.rendererDetached(generation)
  }
  /** 核对完整动作回执，返回接受、重复或拒绝结论。
   * @param receipt 完整身份回执。
   * @param signal 请求取消。
   * @returns 接受、重复或拒绝结论。 */
  @Remote
  report(receipt: PetPlaybackReceipt, signal: AbortSignal): PlaybackOutcome {
    this.owner(signal); return this.store.report(receipt)
  }
  /** 受理owner界面本地动作请求，不伪造Session。
   * @param name 当前动作名。
   * @param appearanceRevision 当前形态修订。
   * @param signal 解析及受理前取消。
   * @returns 官方恢复后的确切live根动作受理记录，不表示实际播放。 */
  @Remote
  play(name: string, appearanceRevision: number, signal: AbortSignal): Promise<PlaybackRecord> {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('pet: 仅拥有者owner界面可操作桌宠')
    const c = this.owner(signal); c.throwIfAborted()
    return Promise.resolve(this.store.play(PET_OWNER_SESSION, name, appearanceRevision, brandString<PetCommandId>(randomUUID())))
  }
  /** 请求owner界面停止当前动作，不唤醒冷Agent。
   * @param signal 请求取消。
   * @returns owner仅请求停止，不为停止唤醒冷Agent，实际完成由报告表达。 */
  @Remote
  stop(signal: AbortSignal): PlaybackRecord | null { this.owner(signal); return this.store.stop() }
  /** 校验原根会话与请求身份后，将桌宠输入入队为用户消息。
   * @param sessionId 当前绑定的原根会话。
   * @param text 桌宠输入。
   * @param requestId 本次输入身份。
   * @param signal 入队前取消。
   * @returns 仅已排队回执，不伪造user来源。 */
  @Remote
  async sendInput(
    sessionId: SessionId, text: string, requestId: string, signal: AbortSignal,
  ): Promise<{ queued: true; requestId: string }> {
    const c = this.owner(signal)
    return executeSendInput({
      ctx: this.ctx, store: this.store, inputs: this.inputs,
      root: sid => this.root(sid), resolveRoot: (sid, sig) => this.resolveRoot(sid, sig),
    }, sessionId, text, requestId, c)
  }
  /** 桌边无状态单轮即时反应（仅用于物理触觉/喂食/轻互动反馈，不维持伪历史、不劫持任务意图、不污染主会话）。
   * @param request 桌宠标识、触发提示、请求幂等身份与可选会话线索。
   * @param signal 请求取消信号。
   * @returns 精简回复文本；失败时返回可展示的错误信息。 */
  @Remote
  async sendEphemeralChat(
    request: { petId?: string; text: string; requestId: string; sessionId?: string; synthetic?: boolean; displayUserText?: string },
    signal: AbortSignal,
  ): Promise<{ ok: boolean; reply?: string; error?: string }> {
    const c = this.owner(signal)
    return this.ephemeralFlight.execute(request, c, {
      ctx: this.ctx,
      readPosture: sessionId => readCompanionPosture(this.ctx, sessionId),
      combineWithLifetime: sig => this.owner(sig),
    })
  }
}
