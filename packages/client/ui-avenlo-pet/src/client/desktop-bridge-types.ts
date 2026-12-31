/** Bridge contracts, voice/speech collaborator types, and internal projection state types for desktop pet integration. */
import type {
  PetChatAffectMood,
  PetDesktopApi,
  PetDesktopAppearance,
  PetDesktopAsset,
} from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type {
  PetAsset,
  PetCatalog,
  PetChatReplyView,
  PetCompanionState,
  PetOrganizeBatchResult,
  PetOrganizedEntry,
  PetPlaybackReceipt,
  PetView,
  PetWhisperView,
  PlaybackOutcome,
} from '@deepseek-ai/dsh-avenlo-pet/types'
import type { PetFeedingTreat, PetGestureKind, PetTodoItem } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { zh, type PetKey } from './locales.ts'
import type { PetWatchRemote } from './resource.ts'
import type { PetPageActions, StartupGreetingStatus } from './types.ts'

/** 桌宠客户端桥接与通话协调使用的本地化翻译函数签名。 */
export type PetCopyTranslate = (this: void, key: PetKey, params?: Record<string, unknown>) => string

/** Owner operations needed by the restricted native projection. */
export interface PetBridgeRemote extends PetWatchRemote, PetPageActions {
  listTodos?(signal: AbortSignal): Promise<readonly PetTodoItem[]>
  addTodo?(this: void, input: { text: string; dueAt: number | null }, signal: AbortSignal): Promise<unknown>
  updateTodo?(
    this: void, id: string, patch: { text?: string; dueAt?: number | null; done?: boolean }, expectedUpdatedAt: number, signal: AbortSignal,
  ): Promise<unknown>
  removeTodo?(this: void, id: string, expectedUpdatedAt: number, signal: AbortSignal): Promise<unknown>
  catalog(this: void, id: string, version: string, signal: AbortSignal): Promise<PetCatalog>
  asset(this: void, id: string, version: string, name: string, signal: AbortSignal): Promise<PetAsset>
  confirmAppearance(this: void, requestId: string, success: boolean, reason: string, signal: AbortSignal): Promise<PetView>
  rendererReady(this: void, sessionId: SessionId | null, generation: number, signal: AbortSignal): Promise<PetView>
  rendererDetached(this: void, generation: number, signal: AbortSignal): Promise<PetView | null>
  report(this: void, receipt: PetPlaybackReceipt, signal: AbortSignal): Promise<PlaybackOutcome>
  recordSleep?(
    this: void, session: SessionId | null, generation: number, interactionId: number, sleeping: boolean, signal: AbortSignal,
  ): Promise<boolean>
  recordGesture?(
    this: void, session: SessionId | null, generation: number, gestureId: number, kind: PetGestureKind, signal: AbortSignal,
  ): Promise<boolean>
  recordFeeding?(this: void, session: SessionId, generation: number, playbackId: string, signal: AbortSignal): Promise<boolean>
  recordFeedingTreat?(this: void, session: SessionId | null, treat: PetFeedingTreat, signal: AbortSignal): Promise<boolean>
  recordNoticeFeedback?(
    this: void,
    request: {
      outcome: 'replied' | 'dismissed' | 'ignored' | 'silenced_after'
      noticeId?: string
      kind?: string
    },
    signal: AbortSignal,
  ): Promise<{
    ok: boolean
    kind?: string
    cooldownMultiplier?: number
    consecutiveNegative?: number
  }>
  sendRichInput?(
    this: void,
    request: {
      petId?: string
      sessionId: string
      paths?: readonly string[]
      inlineImages?: readonly { name: string; mime: string; dataBase64: string }[]
      inlineText?: string
      mode?: 'ask' | 'kb'
    },
    signal: AbortSignal,
  ): Promise<{ ok: boolean; mode: 'ask' | 'kb'; error?: string; warning?: string }>
  sendInput(
    this: void, sessionId: SessionId, text: string, requestId: string, signal: AbortSignal,
  ): Promise<{ queued: true; requestId: string }>
  sendEphemeralChat?(
    this: void,
    request: {
      petId?: string
      text: string
      requestId: string
      sessionId?: string
      synthetic?: boolean
      displayUserText?: string
    },
    signal: AbortSignal,
  ): Promise<{
    ok: boolean
    reply?: string
    error?: string
  }>
  watchChatReplies?(this: void, signal: AbortSignal): AsyncIterable<PetChatReplyView>
  watchWhisper?(this: void, signal: AbortSignal): AsyncIterable<PetWhisperView | null>
  requestWhisper?(
    this: void, sessionId: SessionId, requestId: string, imageName: string | undefined, signal: AbortSignal,
  ): Promise<{ queued: true; requestId: string }>
  requestAutomaticWhisper?(
    this: void, sessionId: SessionId, requestId: string, signal: AbortSignal,
  ): Promise<{ queued: true; requestId: string }>
  cancelWhisper?(this: void, requestId: string, signal: AbortSignal): Promise<boolean>
  synthesizeSpeech?(this: void, text: string, signal: AbortSignal): Promise<string>
  synthesizeSpeechStream?(this: void, text: string, signal: AbortSignal): AsyncIterable<string>
  transcribeSpeech?(this: void, pcm16Base64: string, signal: AbortSignal): Promise<string>
  organizeFiles?(
    this: void,
    request: { petId?: string; paths: readonly string[]; warehouseDir?: string },
    signal: AbortSignal,
  ): Promise<PetOrganizeBatchResult>
  refileOrganizedEntry?(
    this: void,
    request: { petId?: string; entryId: string; category: string; warehouseDir?: string },
    signal: AbortSignal,
  ): Promise<{ ok: boolean; entry?: PetOrganizedEntry; error?: string }>
  undoOrganizedEntry?(
    this: void,
    request: { entryId: string },
    signal: AbortSignal,
  ): Promise<{ ok: boolean; entry?: PetOrganizedEntry; error?: string }>
  openOrganizedEntry?(
    this: void,
    request: { entryId: string },
    signal: AbortSignal,
  ): Promise<{ ok: boolean; entry?: PetOrganizedEntry; error?: string }>
  listOrganizeCategories?(this: void, signal: AbortSignal): Promise<readonly string[]>
}

/** 语音客户端的结构化只读面；具体实现由 avenlo-voice-client 的 Cordis 服务提供。 */
export interface PetVoiceState {
  phase: string
  outputLevel?: number
  error?: string
  muted?: boolean
}

/** Local presentation origin. Never sent to a speech provider. */
interface PetCallIntent {
  readonly pet: true
  readonly petId?: string
}

/** 一个明确 Session 的唯一语音会话；与现有语音模块共用实例。 */
export interface PetVoiceSession {
  readonly callOwner?: 'chat' | 'skydive' | 'pet' | undefined
  readonly petCallId?: string | undefined
  readonly snapshot: PetVoiceState
  subscribe(listener: (state: PetVoiceState) => void): () => void
  start(intent?: PetCallIntent): Promise<void>
  stop(): Promise<void>
  stopConfirmed?(): Promise<void>
  interrupt(): void
  toggleMute(): void
  setPushToTalk?(active: boolean, intent?: PetCallIntent): Promise<void> | void
}

/** 由现有语音拥有者跨桌宠挂载维护的停止确认门槛。 */
export interface PetVoiceStopFence {
  readonly state: 'clear' | 'pending' | 'unknown'
  stop(session: PetVoiceSession): Promise<void>
  retry(): Promise<void>
}

/** Voice playback controls available to the desktop pet bridge. */
export interface PetVoiceControl {
  sessionOf(sessionId: string): PetVoiceSession
  activeSessionId?(): string | undefined
  hasActiveSkydiveCall?(): boolean
  setPushToTalk?(active: boolean, sessionId?: string, intent?: PetCallIntent): Promise<boolean | void> | void
  recordUtterance?(options?: { maxDurationMs?: number; signal?: AbortSignal; onAutoStop?: () => void }): Promise<{
    stop(): Promise<string>
    cancel(): void
  }>
  stopFence?: PetVoiceStopFence
  readonly activity?: { idle: boolean; muted: boolean; stopState: string }
  subscribeActivity?(listener: () => void): () => void
}

/** Supported in-call actions routed through the voice coordinator. */
export type PetCallAction = 'hangup' | 'mute' | 'interrupt'

/** Call status values projected to pet carrier notices. */
export type PetCallPresentation = 'connecting' | 'connected' | 'speaking' | 'ended' | 'failed'

/** Per-pet participant handle inside a shared voice coordinator. */
export interface PetVoiceParticipant {
  present?(generation: number): void
  join(generation: number): Promise<void>
  control(generation: number, action: PetCallAction): Promise<void>
  suspend(generation: number): void
  resume(generation: number): void
  leave(generation?: number): Promise<void>
}

/** 多个桌宠桥共享拨号协调器，只有发起通话的桌宠可接收状态和操作通话。 */
export interface PetVoiceCoordinator {
  participant(petId: string): PetVoiceParticipant
  dispose(): Promise<void>
}

/** 由同一 Client 装配提供的现有 Session 与语音能力。 */
export interface PetVoiceCoordinatorOptions {
  desktop: PetDesktopApi
  ownerToken?: string
  t?: PetCopyTranslate
  newSession(this: void): Promise<SessionId>
  currentSession?(this: void): SessionId | undefined
  openSession?(this: void, sessionId: SessionId): void
  voice?(this: void): PetVoiceControl | undefined
  watchActivity?(this: void, listener: () => void): () => void
  sessionFailedText: string
  onError(this: void, error: unknown): void
  onRecovered?(this: void): void
}

/** Active streaming ASR utterance session sending 16 kHz PCM16 frames over WebSocket. */
export interface PetStreamingSpeechRecorder {
  finish(): Promise<string>
  cancel(): void
}

/** Options for starting a streaming ASR utterance capture session. */
export interface PetStreamingSpeechOptions {
  readonly maxDurationMs?: number
  readonly signal?: AbortSignal
  readonly onPartial?: (text: string) => void
  readonly onAutoStop?: () => void
}

/** Native availability is checked at mount; browsers do not create a fake carrier. */
export interface PetBridgeOptions {
  /** 省略仅用于旧单宠桥；多宠桥从创建到销毁始终绑定同一实例。 */
  petId?: string
  ownerToken?: string
  remote: PetBridgeRemote
  desktop: PetDesktopApi
  t?: PetCopyTranslate
  failureText: string
  actionFailedText: string
  sessionFailedText: string
  queryBalance(this: void, signal: AbortSignal): Promise<string | null>
  startChat(this: void, text: string, requestId: string, signal: AbortSignal): Promise<SessionId>
  newSession(this: void): Promise<SessionId>
  openSession?(this: void, sessionId: SessionId): void
  /** 通过官方会话输入草稿接口（Lexical）预填主对话输入框；返回 `true` 表示已处理。 */
  prefillComposer?(this: void, sessionId: SessionId | undefined, text: string): boolean | Promise<boolean> | void
  currentSession?(this: void): SessionId | undefined
  watchSession?(this: void, listener: () => void): () => void
  voice?(this: void): PetVoiceControl | undefined
  /** 可选语音播报，按表达来源记录失败，并在开始发声时通知驱动嘴型。 */
  onStartupStatus?(this: void, status: StartupGreetingStatus): void
  speech?(this: void, text: string, signal: AbortSignal,
    onPlaybackStart?: () => void, onPlaybackLevel?: (level: number) => void,
    source?: 'startup-greeting' | 'whisper' | 'preview' | 'proactive' | 'chat-reply',
    onStage?: (status: StartupGreetingStatus) => void): Promise<void>
  /** 主动冒泡与桌宠聊天回复是否开启流式语音发声；缺省开启。 */
  proactiveVoiceEnabled?(this: void): boolean
  /** 读取搭子静默状态；静默时抑制自动碎碎念、语音播报和启动招呼声音。 */
  isSilent?(this: void): boolean
  /** 启动招呼可等待连接的首个表达快照；已知静默时直接放弃。 */
  startupExpressionState?(this: void): 'pending' | 'blocked' | 'ready'
  /** 读取搭子当前心情标签，用于启动招呼动态台词。 */
  moodLabel?(this: void): string | undefined
  /** 搭子表达状态或语音活动变化时重新判断自动表达。 */
  watchActivity?(this: void, listener: () => void): () => void
  /** 应用本次启动周期已触发过启动招呼的宠物集合；支持多桥共享去重。 */
  startupGreetedPets?: Set<string>
  /** 显式宠物桥共享的通话协调器；未提供时拒绝拨号。 */
  voiceCoordinator?: PetVoiceCoordinator
  /** 轻量本地 16 kHz PCM16 单句录音器；注入后「语音回复」与热键不拨电话，走识别 -> 临时对话 -> 气泡/TTS。 */
  recordSpeech?(this: void, options?: { maxDurationMs?: number; signal?: AbortSignal; onAutoStop?: () => void }): Promise<{
    stop(): Promise<string>
    cancel(): void
  }>
  /** 全流式 16 kHz PCM16 WebSocket ASR 录音器；可用时实时上屏 partial 并直接提交 done 文本，否则回退 `recordSpeech`。 */
  recordSpeechStream?(this: void, options?: PetStreamingSpeechOptions): Promise<PetStreamingSpeechRecorder>
  onError(this: void, error: unknown): void
  /** 载体重新完成一次激活后清除瞬态错误横幅。 */
  onAlive?(this: void): void
  /** 当用户打断或唤醒软休眠时通知挂接侧锁定本时段不再自动软睡。 */
  onSoftSleepWake?(this: void): void
  /** 是否在桌宠快捷输入发送成功后自动聚焦会话窗口；桌面端默认关闭，仅点击「打开对话」时跳转。 */
  focusSessionOnQuickChat?: boolean
}

/** Validated cross-plugin learning exploration event payload consumed without importing explain packages. */
export interface PetExplainReactionInput {
  readonly kind: 'explored' | 'aha' | 'confused'
  readonly topic: string
  readonly title?: string
  readonly detail?: string
  readonly sessionId?: string
  readonly callId?: string
}

/** Await disposal before replacing the bridge or withdrawing its owner namespace. */
export interface PetBridgeHandle {
  /** Retires the native window. A caller that supplies a callback takes ownership of an unreleased Host generation. */
  dispose(this: void, onLeaseReleaseFailure?: (generation: number) => void): Promise<void>
  readonly done: Promise<void>
  /** Toggle local visual sleep without writing interactionId or companion vitals. */
  setSoftSleep?(this: void, sleeping: boolean): void
  /** Transiently hide or show renderer visibility during global panic without writing pet.json. */
  setPanicHidden?(this: void, hidden: boolean): void
  /** Sync simulated companion mood, vitals, and resting phase to the renderer scheduler. */
  setCompanionState?(this: void, state: PetCompanionState): void
  /** Dispatch a local 0-Token chat affect pulse to the active pet renderer. */
  notifyChatAffect?(this: void, mood: PetChatAffectMood, intensity: number): void
  /** Surface a warm, zero-quiz bubble reaction to an interactive explain exploration event. */
  notifyExplainReaction?(this: void, reaction: PetExplainReactionInput): boolean
  /** Check whether renderer is idle and eligible for ambient soft sleep at `nowMs`. */
  isIdleEligible?(this: void, nowMs?: number): boolean
  /** Return whether the pet was explicitly put to sleep via the bubble sleep action. */
  isManualSleeping?(this: void): boolean
  /** Sync desktop edge-peek and window-supervisor preferences to the active renderer. */
  setDesktopInteraction?(this: void, config: {
    readonly edgePeekEnabled?: boolean | undefined
    readonly windowSupervisorEnabled?: boolean | undefined
  }): void
}

/** Speech playback source tag used for cancellation and stage routing. */
export type PetSpeechSource = 'startup-greeting' | 'whisper' | 'proactive' | 'chat-reply'

/** Active appearance projection lifecycle state tracked by the desktop bridge. */
export interface BridgeProjection {
  key: string
  generation: number
  requestId: string
  id: string
  version: string
  revision: number
  candidate: boolean
  controller: AbortController
  nativeReady: boolean
  sent: boolean
  prepared: boolean
  confirming: boolean
  readySession: SessionId | null | undefined
  handshakeTimer?: ReturnType<typeof setTimeout> | undefined
  startupTimer?: ReturnType<typeof setTimeout>
  startupGreeting?: { text: string | undefined; expiresAt: number; waitUntil: number | undefined } | false
  feedingActions?: ReadonlySet<string>
  drinkActions?: ReadonlySet<string>
  packet?: PetDesktopAppearance
  committed?: PetView
  activationRequested: boolean
  activated: boolean
  activatedAt?: number
  rejected: boolean
}

/** In-flight whisper request state tracked by the bridge speech/whisper controller. */
export interface BridgeWhisperAttempt {
  requestId: string
  generation: number
  controller: AbortController
  automatic: boolean
  sessionId?: SessionId
  dispatched: boolean
  acknowledged: boolean
  cancelled: boolean
  result?: PetWhisperView
  timer: ReturnType<typeof setTimeout>
}

/** Session-scoped interaction serialization boundary. */
export interface BridgeInteractionScope {
  session: SessionId | undefined
  since: number
  controller: AbortController
}

/**
 * Format a localized pet copy string using `t` when available, falling back to `zh` with `{name}` interpolation.
 * @param t - Optional locale translator injected from the client plugin.
 * @param key - Typed key in the `avenlo.pet` locale namespace.
 * @param params - Optional placeholder interpolation values.
 * @returns Localized display copy.
 */
export function formatPetLocaleCopy(
  t: PetCopyTranslate | undefined,
  key: PetKey,
  params?: Record<string, string | number>,
): string {
  if (t !== undefined) return t(key, params)
  let text: string = zh[key]
  if (params !== undefined) {
    for (const [name, value] of Object.entries(params)) {
      text = text.replaceAll(`{${name}}`, String(value))
    }
  }
  return text
}

/**
 * Strip disallowed control characters (preserving tabs and newlines), truncate safely by Unicode
 * code point within `maxLength` UTF-16 code units, and trim outer whitespace for Pet IPC notices.
 * @param raw - Untrusted notice string to sanitize.
 * @param maxLength - Maximum UTF-16 code-unit length (defaults to 256).
 * @returns Sanitized and trimmed notice text.
 */
export function sanitizeNoticeText(raw: string, maxLength = 256): string {
  if (maxLength <= 0 || raw.length === 0) return ''
  let cleaned = ''
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0
    if ((code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f) continue
    cleaned += ch
  }
  const trimmed = cleaned.trim()
  if (trimmed.length === 0) return ''
  let result = ''
  for (const ch of trimmed) {
    if (result.length + ch.length > maxLength) break
    result += ch
  }
  return result.trim()
}

/**
 * Map `items` asynchronously with bounded sliding-window concurrency, preserving input order.
 * @param items - Ordered input elements to process.
 * @param limit - Maximum concurrent workers in flight.
 * @param run - Async mapper called with each item and its original index.
 * @returns Ordered resolved results array.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  const iterator = items.entries()
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    for (const [index, item] of iterator) {
      results[index] = await run(item, index)
    }
  })
  await Promise.all(workers)
  return results
}

/**
 * Build a wire-safe `companion-state` desktop command payload from a partial companion state snapshot.
 * @param generation - Active pet renderer generation.
 * @param payloadState - Normalized companion state including optional `voiceCallActive` flag.
 * @returns Wire command accepted by `PetDesktopApi.command`.
 */
export function buildCompanionStateCommand(
  generation: number,
  payloadState: PetCompanionState,
): Extract<import('@deepseek-ai/dsh-avenlo-pet/desktop').PetDesktopCommand, { kind: 'companion-state' }> {
  return {
    kind: 'companion-state',
    generation,
    ...(payloadState.petName === undefined ? {} : { petName: payloadState.petName }),
    ...(payloadState.mood === undefined ? {} : { mood: { ...payloadState.mood } }),
    ...(payloadState.vitals === undefined ? {} : { vitals: { ...payloadState.vitals } }),
    ...(payloadState.resting === undefined ? {} : { resting: payloadState.resting }),
    ...(payloadState.activity === undefined ? {} : { activity: payloadState.activity }),
    ...(payloadState.moodLabel === undefined ? {} : { moodLabel: payloadState.moodLabel }),
    ...(payloadState.anger === undefined ? {} : { anger: payloadState.anger }),
    ...(payloadState.primarySide === undefined ? {} : { primarySide: payloadState.primarySide }),
    ...(payloadState.vibePreset === undefined ? {} : { vibePreset: payloadState.vibePreset }),
    ...(payloadState.fullscreenSuppressed === undefined ? {} : { fullscreenSuppressed: payloadState.fullscreenSuppressed }),
    ...(payloadState.silent === undefined ? {} : { silent: payloadState.silent }),
    ...(payloadState.voiceCallActive === undefined ? {} : { voiceCallActive: payloadState.voiceCallActive }),
  }
}

/** On-demand lazy action hydration state attached to a committed bridge projection. */
export interface LazyProjectionAssets {
  readonly header: {
    readonly generation: number
    readonly requestId: string
    readonly appearanceId: string
    readonly appearanceVersion: string
    readonly appearanceRevision: number
  }
  readonly catalog: PetCatalog
  readonly actionsByName: ReadonlyMap<string, Pick<PetDesktopAsset, 'name' | 'role'>>
  readonly loaded: Map<string, PetDesktopAsset>
  lazySeq: number
  syncChain: Promise<void>
}

/**
 * Log optional desktop bridge degradations without triggering user-facing failure banners.
 * @param scope - Short diagnostic context label.
 * @param error - Caught error value.
 * @param signal - Optional cancellation signal; aborted callers suppress logging.
 */
export function reportOptionalBridgeFailure(scope: string, error: unknown, signal?: AbortSignal): void {
  if (signal?.aborted === true || (error instanceof DOMException && error.name === 'AbortError')) return
  console.debug(`[ui-avenlo-pet] ${scope}:`, error)
}
