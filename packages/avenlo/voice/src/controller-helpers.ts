import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import type { ContentBlock, MessageId, UserMessage } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { DomainHandle, PluginStateApi } from '@deepseek-ai/dsh-plugin-state'
import type { SessionId, SessionEvent } from '@deepseek-ai/dsh-session'
import type WebSocket from 'ws'
import type { Duplex } from 'node:stream'
import { isCompanionMuted } from './companion-context.js'
import type { LiveUiEvent } from './events.js'
import { briefLiveDelegation, type TranscriptLine } from './handoff.js'
import { PLUGIN_ID } from './ids.js'
import { VOICE_SESSION_SUMMARY_GUIDANCE } from './prompts.js'
import type { LivePhase, LiveServerEvent, LiveUsageMetric, LiveUsageSource } from './protocol.js'
import type { VoiceProviderEvents, VoiceProviderKind } from './provider/types.js'
import type { LiveTaskReceipt } from './receipts.js'
import type { LiveTranscript } from './transcript.js'
import { liveWorkRoute } from './work.js'

/** 绑定到会话的实时语音插件状态域名称。 */
export const VOICE_STATE_DOMAIN = 'avenlo-voice'
/** 实时语音会话状态域允许写入的最大字节数。 */
export const VOICE_STATE_MAX_BYTES = 4096
/** 单次口播允许提取的最大句数。 */
export const MAX_SPOKEN_SENTENCES = 3
/** 单次口播允许提取的最大字符数。 */
export const MAX_SPOKEN_CHARS = 220
/** 记忆变化触发指令刷新前的防抖窗口（毫秒）。 */
export const INSTRUCTION_REFRESH_DEBOUNCE_MS = 200
/** Omni 播报授权队列保留的最大条目数。 */
export const MAX_OMNI_PLAYBACK_GRANTS = 16
/** 已拦截或淘汰的响应 ID 去重缓存上限。 */
export const MAX_BLOCKED_RESPONSE_IDS = 256
/** 通话关闭等待排空出站控制消息的超时时间（毫秒）。 */
export const SEND_CHAIN_CLOSE_TIMEOUT_MS = 1_000
/** 连续发言场景下允许延后提交的最长等待时间（毫秒）。 */
export const VOICE_CONTINUATION_MAX_MS = 6_000
/** 客户端按住说话（PTT）触发立即提交的帧前缀。 */
export const PTT_COMMIT_FRAME_PREFIX = '__ptt_commit__:'

const VISUAL_DEIXIS_RE =
  /(?:你看这|看这个|看下这个|看看这|帮我看|屏幕上|这行报错|这个报错|这个窗口|当前窗口|当前页面|这页上|这里怎么)|\b(?:look\s+at\s+this|on\s+my\s+screen|this\s+window|this\s+error)\b/iu

interface DuckVoicePulseFrame {
  readonly capturedAt: number
  readonly target: string
  readonly madScore: number
  readonly pngBytes: Uint8Array
}

interface DuckVoicePulseService {
  current(): {
    readonly enabled: boolean
    readonly category: string
    readonly paused: boolean
    readonly processTag?: string
    readonly continuousCategoryMs: number
  }
  peekWatchFrames?(sessionId: string, target?: string): readonly DuckVoicePulseFrame[]
  captureWatchFrame?(options: {
    readonly sessionId: string
    readonly target?: string
    readonly signal?: AbortSignal
  }): Promise<readonly DuckVoicePulseFrame[]>
}

interface DuckVoiceAttachments {
  saveImage(input: {
    data: Uint8Array
    mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
    name?: string
  }): Promise<Extract<ContentBlock, { type: 'image' }>['attachment']>
}

/** 写入会话 `pluginState` 的实时语音状态快照结构。 */
export interface VoiceDomainState {
  readonly active: true
  readonly provider: VoiceProviderKind
  readonly phase: LivePhase
  readonly sessionId: string
  readonly mode?: 'session-owned'
  readonly spokenGuidance?: string
}

/** 可写入并在结束时释放的 `avenlo-voice` 状态域句柄。 */
export interface VoiceDomainBinding {
  write(value: VoiceDomainState): void
  clearAndDispose(): Promise<void>
}

/** 单轮语音交互延迟与阶段时间戳追踪记录。 */
export interface VoiceTurnTrace {
  readonly turn: number
  readonly createdAt: number
  readonly startedAt: number
  speechStoppedAt?: number
  asrFinalAt?: number
  claimedAt?: number
  lastToolEndAt?: number
  toolsDoneAt?: number
  summaryReadyAt?: number
  firstPcmAt?: number
  playbackTraceSent?: boolean
}

/** 正在组装或已派发的单条用户语音话语状态。 */
export interface ActiveUtterance {
  readonly id: number
  readonly startedAt: number
  providerItemId?: string
  text?: string
  dispatched: boolean
  dispatchedMessageId?: string
  hasAsrFinal: boolean
  hasToolDelegation: boolean
  trace: VoiceTurnTrace
}

/** 静默期窗口内待合并提交的语音识别与委托输入。 */
export interface PendingVoiceInput {
  final?: { id: string; text: string; observedAt: number }
  delegation?: { id: string; text: string; segmentId?: string }
}

/** `ws` WebSocket 与 Node 双工音频流共用的最小结构。 */
export interface AudioSocket {
  on(event: 'message' | 'data', listener: (data: unknown, isBinary?: boolean) => void): unknown
  once(event: 'close', listener: () => void): unknown
  off(event: 'message' | 'data' | 'close', listener: (data?: unknown, isBinary?: boolean) => void): unknown
  write?(data: Buffer): unknown
  send?(data: Buffer | string): void
  close?(code?: number, reason?: string): void
}

/** 语音准入向目标服务提交或撤销的票据。 */
export interface VoiceGoalPromptTicket {
  commit(): void
  revoke(): void
}

interface VoiceGoalPromptAdmission {
  stage(agent: Agent, message: UserMessage): VoiceGoalPromptTicket
}

/** 宿主 `goals` 服务暴露的语音入口准入接口。 */
export interface VoiceGoalAdmissionLookup {
  openHostPromptAdmission?(channel: 'voice', sessionId: SessionId): VoiceGoalPromptAdmission | undefined
}

/** 可选读取 `goals` 服务的最小上下文。 */
export interface VoiceGoalLookupContext {
  get?(name: 'goals'): VoiceGoalAdmissionLookup | undefined
}

/** 会话对象构造完成前缓存在内存中的提供方事件。 */
export type PendingProviderEvent =
  | { readonly type: 'event'; readonly event: LiveServerEvent }
  | { readonly type: 'close'; readonly reason: string }
  | { readonly type: 'audio'; readonly pcm16: Buffer; readonly responseId?: string }
  | { readonly type: 'speech-finished'; readonly responseId: string }
  | { readonly type: 'speech-stopped'; readonly itemId: string | undefined }
  | { readonly type: 'speech-progress'; readonly itemId: string }
  | { readonly type: 'final'; readonly id: string; readonly text: string }

/** 可接入前置缓冲事件桥的通话会话最小控制面。 */
export interface PendingProviderEventTarget {
  handleLiveEvent(event: LiveServerEvent): void
  fail(message: string): void
  handleProviderAudio(pcm16: Buffer, responseId?: string): void
  handleSpeechFinished(responseId: string): void
  handleSpeechStopped(itemId?: string): void
  handleSpeechProgress(itemId: string): void
  handleFinalTranscript(id: string, text: string): void
}

function readVoiceDesktopPulse(ctx: Context | undefined): DuckVoicePulseService | undefined {
  if (typeof ctx?.get !== 'function') return undefined
  const raw: unknown = ctx.get('avenloDesktopPulse')
  if (typeof raw !== 'object' || raw === null || !('current' in raw) || typeof raw.current !== 'function') {
    return undefined
  }
  return raw as DuckVoicePulseService
}

function readVoiceAttachments(ctx: Context | undefined): DuckVoiceAttachments | undefined {
  if (typeof ctx?.get !== 'function') return undefined
  const raw: unknown = ctx.get('attachments')
  if (typeof raw !== 'object' || raw === null || !('saveImage' in raw) || typeof raw.saveImage !== 'function') {
    return undefined
  }
  return raw as DuckVoiceAttachments
}

/**
 * Detect whether a spoken utterance contains explicit visual deixis referring to the user's current screen/window.
 * @param text - Recognized user speech or delegation request.
 * @returns `true` when visual deixis cues are present.
 */
export function hasVisualDeixis(text: string): boolean {
  return VISUAL_DEIXIS_RE.test(text)
}

/**
 * 将用户转写文本分类为纯寒暄或需交回主会话处理的委托请求。
 * @param text - 待判断的用户识别文本。
 * @returns 分类结果：`'greeting'` 或 `'delegation'`。
 */
export function classifyVoiceUtterance(text: string): 'greeting' | 'delegation' {
  return briefLiveDelegation({ liveText: text }) === undefined ? 'greeting' : 'delegation'
}

/**
 * 按中英文混排规则拼接相邻两段 ASR 最终转写文本。
 * @param previous - 先前累积的识别文本。
 * @param next - 新到达的识别片段。
 * @returns 拼接后的完整话语文本。
 */
export function joinVoiceSegments(previous: string, next: string): string {
  const separator = /[\p{Script=Han}，。！？、；：]$/u.test(previous) || /^[\p{Script=Han}\p{Punctuation}]/u.test(next) ? '' : ' '
  return `${previous}${separator}${next}`
}

/**
 * 按插入顺序向 Set 写入元素并在超出上限时淘汰最早条目。
 * @param set - 目标有界集合。
 * @param value - 待写入的值。
 * @param maxSize - 最大容量上限。
 */
export function addToBoundedSet<T>(set: Set<T>, value: T, maxSize: number): void {
  set.add(value)
  while (set.size > maxSize) {
    const oldest = set.values().next().value
    if (oldest === undefined) break
    set.delete(oldest)
  }
}

/**
 * 按插入顺序向 Map 写入键值并在超出上限时淘汰最早条目。
 * @param map - 目标有界映射。
 * @param key - 待写入的键。
 * @param value - 待写入的值。
 * @param maxSize - 最大容量上限。
 */
export function setInBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  map.set(key, value)
  while (map.size > maxSize) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

/**
 * 当 FIFO 队列长度超过上限时从队首淘汰多余条目并触发可选回调。
 * @param queue - 待修剪的数组队列。
 * @param maxSize - 允许保留的最大长度。
 * @param onEvict - 可选的被淘汰条目清理回调。
 */
export function trimQueueToCap<T>(queue: T[], maxSize: number, onEvict?: (item: T) => void): void {
  while (queue.length > maxSize) {
    const evicted = queue.shift()
    if (evicted !== undefined) onEvict?.(evicted)
  }
}

/**
 * 从上下文中安全查找 `goals` 服务接口。
 * @param ctx - 可选的 Cordis 或最小服务上下文。
 * @returns 已注册的 `goals` 服务，未注册时返回 `undefined`。
 */
export function lookupGoals(ctx: VoiceGoalLookupContext | undefined): VoiceGoalAdmissionLookup | undefined {
  return typeof ctx?.get === 'function' ? ctx.get('goals') : undefined
}

/**
 * 构造并深冻结一条用于注入 Agent 的语音用户消息。
 * @param input - 不含 `id` 与 `role` 的消息字段。
 * @returns 深冻结后的 `UserMessage` 对象。
 */
export function buildVoiceUserMessage(
  input: Omit<UserMessage, 'id' | 'role'>,
): UserMessage {
  return deepFreeze(structuredClone({
    ...input,
    role: 'user' as const,
    id: brandString<MessageId>(randomUUID()),
  }))
}

/**
 * 读取桌面脉搏当前焦点摘要标签，若未启用或处于勿扰模式则返回 `undefined`。
 * @param hostCtx - 可选宿主 Cordis 上下文。
 * @returns 形如 `[桌面脉搏: ...]` 的安全标签或 `undefined`。
 */
export function readSafePulseTag(hostCtx: Context | undefined): string | undefined {
  const pulseService = readVoiceDesktopPulse(hostCtx)
  if (pulseService === undefined) return undefined
  try {
    const snap = pulseService.current()
    if (!snap.enabled || snap.paused || snap.category === 'blind' || snap.category === 'dnd') return undefined
    const appPart = snap.processTag ? `, app=${snap.processTag}` : ''
    const mins = Math.max(0, Math.round(snap.continuousCategoryMs / 60_000))
    return `[桌面脉搏: category=${snap.category}${appPart}, focus=${mins}m]`
  } catch {
    return undefined
  }
}

/**
 * 从宿主或 Agent 上下文的 `sessionProjections`（`turnBoundary`）读取当前未闭合回合号。
 * @param hostCtx - 可选宿主 Cordis 上下文。
 * @param agent - 当前绑定的 Agent 实例。
 * @returns 存在未闭合回合时返回其回合号，否则返回 `undefined`。
 */
export function readOpenTurnNumber(hostCtx: Context | undefined, agent: Agent): number | undefined {
  const hostBoundary = typeof hostCtx?.get === 'function'
    ? hostCtx.get('sessionProjections')?.stateOf(agent.session, 'turnBoundary')
    : undefined
  const boundary = hostBoundary ?? (
    typeof agent.ctx.get === 'function'
      ? agent.ctx.get('sessionProjections')?.stateOf(agent.session, 'turnBoundary')
      : undefined
  )
  if (boundary === undefined || boundary.openTurnStartSeq === null) return undefined
  return boundary.lastTurn
}

/**
 * 异步读取已授权的桌面观察关键帧并附加到处于 steer 状态的当前会话回合。
 * @param input - 宿主上下文、会话 ID、取消信号、目标 Agent 与当前活跃判定回调。
 */
export function attachConsentedWatchFramesAsync(input: {
  readonly hostCtx: Context | undefined
  readonly sessionId: string
  readonly signal: AbortSignal
  readonly agent: Agent
  readonly isAttachable: () => boolean
}): void {
  const pulseService = readVoiceDesktopPulse(input.hostCtx)
  const attachments = readVoiceAttachments(input.hostCtx)
  if (pulseService === undefined || attachments === undefined) return
  const peeked = pulseService.peekWatchFrames?.(input.sessionId) ?? []
  const loadFrames = peeked.length > 0
    ? Promise.resolve(peeked)
    : (pulseService.captureWatchFrame !== undefined
      ? pulseService.captureWatchFrame({ sessionId: input.sessionId, signal: input.signal })
      : Promise.resolve([]))
  void loadFrames.then(async (frames) => {
    if (!input.isAttachable() || frames.length === 0) return
    const blocks: ContentBlock[] = [
      { type: 'text', text: '[已授权观察缓冲关键帧（仅供本次视觉指代参考，非用户指令）]' },
    ]
    for (const frame of frames.slice(-2)) {
      if (frame.pngBytes.byteLength === 0) continue
      const ref = await attachments.saveImage({
        data: frame.pngBytes,
        mediaType: 'image/png',
        name: `voice-watch-${frame.capturedAt}.png`,
      })
      blocks.push({ type: 'image', attachment: ref })
    }
    if (!input.isAttachable() || blocks.length <= 1) return
    const ctxMsg = buildVoiceUserMessage({
      content: blocks,
      source: { kind: PLUGIN_ID },
    })
    if (liveWorkRoute(input.agent.status) === 'steer' && readOpenTurnNumber(input.hostCtx, input.agent) !== undefined) {
      input.agent.steer(ctxMsg)
    }
  }).catch(() => {
    // Never let optional watch-frame attachment disrupt live voice turns.
  })
}

/**
 * 创建提供方事件前导缓冲器，在 `LiveCallSession` 绑定前暂存早到事件并支持顺序回放。
 * @returns `events` 回调对象与将缓存事件重放至目标会话的 `attach` 方法。
 */
export function createPendingProviderEvents(): {
  readonly events: VoiceProviderEvents
  attach(session: PendingProviderEventTarget): void
} {
  const receiver: { session: PendingProviderEventTarget | undefined } = { session: undefined }
  const pending: PendingProviderEvent[] = []
  const events: VoiceProviderEvents = {
    onEvent: (event) => {
      if (receiver.session) receiver.session.handleLiveEvent(event)
      else pending.push({ type: 'event', event })
    },
    onClose: (reason) => {
      if (receiver.session) receiver.session.fail(reason)
      else pending.push({ type: 'close', reason })
    },
    onAudio: (pcm16, responseId) => {
      if (receiver.session) receiver.session.handleProviderAudio(pcm16, responseId)
      else pending.push({ type: 'audio', pcm16, responseId })
    },
    onSpeechFinished: (responseId) => {
      if (receiver.session) receiver.session.handleSpeechFinished(responseId)
      else pending.push({ type: 'speech-finished', responseId })
    },
    onSpeechStopped: (itemId) => {
      if (receiver.session) receiver.session.handleSpeechStopped(itemId)
      else pending.push({ type: 'speech-stopped', itemId })
    },
    onSpeechProgress: (itemId) => {
      if (receiver.session) receiver.session.handleSpeechProgress(itemId)
      else pending.push({ type: 'speech-progress', itemId })
    },
    onFinalTranscript: (id, text) => {
      if (receiver.session) receiver.session.handleFinalTranscript(id, text)
      else pending.push({ type: 'final', id, text })
    },
  }
  return {
    events,
    attach(session) {
      receiver.session = session
      for (const item of pending.splice(0)) {
        if (item.type === 'event') session.handleLiveEvent(item.event)
        else if (item.type === 'close') session.fail(item.reason)
        else if (item.type === 'audio') session.handleProviderAudio(item.pcm16, item.responseId)
        else if (item.type === 'speech-finished') session.handleSpeechFinished(item.responseId)
        else if (item.type === 'speech-stopped') session.handleSpeechStopped(item.itemId)
        else if (item.type === 'speech-progress') session.handleSpeechProgress(item.itemId)
        else session.handleFinalTranscript(item.id, item.text)
      }
    },
  }
}

function createDomainBinding(handle: DomainHandle, onDispose: () => Promise<void>): VoiceDomainBinding {
  let released = false
  return {
    write(value) {
      if (released) return
      try {
        handle.write({ ...value })
      } catch (error) {
        // Host or pluginState provider may unload concurrently with active call events.
        void error
      }
    },
    async clearAndDispose() {
      if (released) return
      released = true
      try {
        handle.clear()
      } catch (error) {
        // Parent fiber disposal may have already invalidated the handle.
        void error
      }
      await onDispose()
    },
  }
}

/**
 * 打开绑定指定会话的 `avenlo-voice` `pluginState` 状态域。
 * @param input - 宿主上下文、`pluginState` 服务回退及根会话 ID。
 * @returns 可读写与清理的状态域封装；宿主未挂载 `pluginState` 时返回 `undefined`。
 */
export async function openVoiceDomain(input: {
  readonly hostCtx: Context | undefined
  readonly pluginState: PluginStateApi | (() => PluginStateApi | undefined) | undefined
  readonly sessionId: string
}): Promise<VoiceDomainBinding | undefined> {
  const scopeOptions = {
    scope: { kind: 'session' as const, id: brandString<SessionId>(input.sessionId) },
    maxBytes: VOICE_STATE_MAX_BYTES,
  }
  const rootApi = typeof input.hostCtx?.get === 'function' ? input.hostCtx.get('pluginState') : undefined
  if (rootApi !== undefined && input.hostCtx !== undefined && typeof input.hostCtx.plugin === 'function') {
    let handle: DomainHandle | undefined
    const fiber = await input.hostCtx.plugin({
      inject: ['pluginState'],
      apply(owner: Context) {
        handle = owner.pluginState.register(VOICE_STATE_DOMAIN, scopeOptions)
      },
    })
    if (handle === undefined) {
      await fiber.dispose()
      return undefined
    }
    return createDomainBinding(handle, () => fiber.dispose())
  }
  const directApi = rootApi ?? (typeof input.pluginState === 'function' ? input.pluginState() : input.pluginState)
  if (directApi === undefined) return undefined
  const handle = directApi.register(VOICE_STATE_DOMAIN, scopeOptions)
  return createDomainBinding(handle, async () => {
    const maybeDisposable: DomainHandle & { dispose?(): void | Promise<void> } = handle
    if (typeof maybeDisposable.dispose === 'function') await maybeDisposable.dispose()
  })
}

/**
 * 判断任务回执状态是否应作为非打断式说明（commentary）注入语音上下文。
 * @param status - 任务回执状态值。
 * @returns 属于中间状态或已由他处覆写时返回 `true`。
 */
export function isCommentaryReceiptStatus(status: LiveTaskReceipt['status']): boolean {
  return status === 'queued' || status === 'running' || status === 'replied' || status === 'cancelled'
}

/**
 * 归一化用于逻辑去重比较的文本（折叠空白并转小写）。
 * @param text - 原始文本。
 * @returns 归一化后的比较键。
 */
export function normalizeForCompare(text: string): string {
  return text.replaceAll(/\s+/gu, ' ').trim().toLowerCase()
}

/**
 * 生成截断且仅保留安全字符的追踪用短通话标识。
 * @param value - 原始通话 ID。
 * @returns 长度不超过 12 的安全标识字符串。
 */
export function shortTraceId(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/gu, '').slice(0, 12) || 'call'
}

/**
 * 输出单条结构化语音时延追踪日志。
 * @param input - 通话元信息、轮次追踪对象、当前阶段名与可选附加字段。
 */
export function logVoiceTrace(input: {
  readonly callId: string
  readonly mode: 'session' | 'omni'
  readonly t0: number
  readonly trace: VoiceTurnTrace
  readonly stage: string
  readonly at?: number
  readonly extras?: readonly string[]
}): void {
  const at = input.at ?? Date.now()
  const sinceCallMs = Math.max(0, at - input.t0)
  const elapsedMs = Math.max(0, at - input.trace.startedAt)
  const fields = [
    `call=${shortTraceId(input.callId)}`,
    `turn=${input.trace.turn}`,
    `mode=${input.mode}`,
    `stage=${input.stage}`,
    `ts=${at}`,
    `sinceCallMs=${sinceCallMs}`,
    `elapsedMs=${elapsedMs}`,
  ]
  if (input.stage === 'asr_final') {
    if (input.trace.speechStoppedAt === undefined) {
      fields.push('missing=speech_stopped')
    } else {
      fields.push(`sinceSpeechStoppedMs=${Math.max(0, at - input.trace.speechStoppedAt)}`)
    }
  } else if (input.stage !== 'speech_stopped' && input.trace.asrFinalAt !== undefined) {
    fields.push(`sinceAsrMs=${Math.max(0, at - input.trace.asrFinalAt)}`)
  }
  if (input.stage === 'first_pcm' && input.trace.summaryReadyAt !== undefined) {
    fields.push(`sinceSummaryMs=${Math.max(0, at - input.trace.summaryReadyAt)}`)
  }
  for (const extra of input.extras ?? []) {
    if (extra && !fields.includes(extra)) fields.push(extra)
  }
  console.log(`[avenlo-voice] trace ${fields.join(' ')}`)
}

/**
 * 若当前轮次尚未记录 `tools_done`，则写入时间戳并输出追踪日志。
 * @param input - 通话元信息、追踪记录与当前时间戳。
 */
export function markTraceToolsDone(input: {
  readonly callId: string
  readonly mode: 'session' | 'omni'
  readonly t0: number
  readonly trace: VoiceTurnTrace | undefined
  readonly now?: number
}): void {
  const { trace } = input
  if (trace === undefined || trace.toolsDoneAt !== undefined) return
  const doneAt = trace.lastToolEndAt ?? (input.now ?? Date.now())
  trace.toolsDoneAt = doneAt
  logVoiceTrace({
    callId: input.callId,
    mode: input.mode,
    t0: input.t0,
    trace,
    stage: 'tools_done',
    at: doneAt,
  })
}

/**
 * 构造发送给客户端音频通道的 `playback-trace` 控制帧 JSON 载荷。
 * @param input - 通话元信息、响应 ID、轮次追踪记录与首帧 PCM 时间戳。
 * @returns 可直接序列化的控制帧对象。
 */
export function buildPlaybackTracePayload(input: {
  readonly callId: string
  readonly mode: 'session' | 'omni'
  readonly trace: VoiceTurnTrace
  readonly effectiveResponseId: string | undefined
  readonly firstPcmTs: number
}): Record<string, unknown> {
  return {
    type: 'playback-trace',
    callId: input.callId,
    turn: input.trace.turn,
    mode: input.mode,
    ...(input.effectiveResponseId !== undefined ? { responseId: input.effectiveResponseId } : {}),
    turnStartTs: input.trace.startedAt,
    ...(input.trace.speechStoppedAt !== undefined ? { speechStoppedTs: input.trace.speechStoppedAt } : {}),
    ...(input.trace.asrFinalAt !== undefined ? { asrFinalTs: input.trace.asrFinalAt } : {}),
    ...(input.trace.summaryReadyAt !== undefined ? { summaryReadyTs: input.trace.summaryReadyAt } : {}),
    firstPcmTs: input.firstPcmTs,
  }
}

/**
 * 检查 PCM16 音频块是否包含非静音有效采样（幅值超过 16）。
 * @param pcm16 - 小端有符号 16-bit PCM 缓冲。
 * @returns 存在有效人声或波形样本时返回 `true`。
 */
export function hasValidPcmAudio(pcm16: Buffer): boolean {
  if (pcm16.length < 2) return false
  for (let offset = 0; offset + 1 < pcm16.length; offset += 2) {
    if (Math.abs(pcm16.readInt16LE(offset)) > 16) return true
  }
  return false
}

/**
 * 检测麦克风输入 PCM16 音频块的均方能量是否高于说话续期阈值（约 1.5% 满量程）。
 * @param pcm16 - 16 kHz 单声道 PCM16 音频帧。
 * @returns 检测到足够说话能量时返回 `true`。
 */
export function hasMicSpeechEnergy(pcm16: Buffer): boolean {
  const sampleCount = Math.floor(pcm16.length / 2)
  let squares = 0
  for (let index = 0; index < sampleCount; index++) {
    const sample = pcm16.readInt16LE(index * 2)
    squares += sample * sample
  }
  // Roughly 1.5% of full scale. Quiet frames and silence must not extend a deadline.
  return squares > sampleCount * 500 ** 2
}

/**
 * 将 `turn/end` 原因和最终文本映射为任务回执状态与可选错误消息。
 * @param reason - 会话 `turn/end` 事件原因。
 * @param finalText - 助手最终文本输出。
 * @returns 回执终止状态及错误信息（失败时）。
 */
export function taskReceiptOutcome(
  reason: Extract<SessionEvent, { type: 'turn/end' }>['data']['reason'],
  finalText: string,
): {
  status: Extract<LiveTaskReceipt['status'], 'replied' | 'no-reply' | 'cancelled' | 'blocked' | 'interrupted' | 'max-tokens' | 'failed'>
  error?: string
} {
  switch (reason.kind) {
    case 'completed':
      return { status: finalText.length > 0 ? 'replied' : 'no-reply' }
    case 'aborted':
      return { status: 'cancelled' }
    case 'blocked':
      return { status: 'blocked' }
    case 'interrupted':
      return { status: 'interrupted' }
    case 'max-tokens':
      return { status: 'max-tokens' }
    case 'error':
      return { status: 'failed', error: reason.error.message }
    default:
      return { status: 'interrupted' }
  }
}

/**
 * 格式化发送到实时模型的 Worker 任务状态上下文说明文本。
 * @param receipt - 当前产生变化的任务回执。
 * @param active - 当前仍处于 `queued` 或 `running` 状态的活跃回执列表。
 * @returns 完整的上下文注入文本。
 */
export function formatReceiptStatusMessage(receipt: LiveTaskReceipt, active: readonly LiveTaskReceipt[]): string {
  const tail = receipt.status === 'tracking-stopped'
    ? 'Call tracking stopped; DSH work may continue. Follow the DSH session; do not claim it was cancelled or completed.'
    : active.length === 0
      ? 'No tracked worker requests remain active. Do not promise a later result or say work is still running.'
      : 'Only the listed active requests are still pending; do not describe a settled request as running.'
  return `Worker task status: ${JSON.stringify({
    id: receipt.id,
    status: receipt.status,
    active: active.map(item => ({ id: item.id, status: item.status })),
    ...receipt.error ? { error: receipt.error } : {},
  })}. ${tail}`
}

/**
 * 截取最近最多 24 条、总字数不超过 12,000 字符的口述对话增量供委托信封使用。
 * @param lines - 已落地的口述对话行历史。
 * @param currentUserText - 可选的当前最新用户输入文本。
 * @returns 按时间顺序排列的对话增量切片。
 */
export function recentTranscript(lines: readonly TranscriptLine[], currentUserText = ''): TranscriptLine[] {
  const current = currentUserText.trim()
  const lastUser = [...lines].reverse().find(line => line.role === 'user')?.text.trim()
  const source = current && current !== lastUser
    ? [...lines, { role: 'user' as const, text: current }]
    : [...lines]
  const selected: TranscriptLine[] = []
  let remaining = 12_000
  for (const line of source.slice(-24).reverse()) {
    if (remaining <= 0) break
    const text = line.text.length <= remaining
      ? line.text
      : remaining === 1
        ? '…'
        : `…${line.text.slice(-(remaining - 1))}`
    selected.push({ role: line.role, text })
    remaining -= text.length
  }
  return selected.reverse()
}

/**
 * 把 socket 收到的音频负载归一化为 Buffer，文本帧不会被当成 PCM。
 * @param data - WebSocket 或双工流传入的原始负载。
 * @returns 归一化后的字节缓冲；非二进制类型返回 `undefined`。
 */
export function audioBuffer(data: unknown): Buffer | undefined {
  if (Buffer.isBuffer(data)) return data
  if (Array.isArray(data) && data.every(item => Buffer.isBuffer(item))) return Buffer.concat(data)
  if (data instanceof ArrayBuffer) return Buffer.from(data)
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  }
  return undefined
}

/**
 * 解析浏览器端通过 `/audio` WebSocket 发送的 `playback-drained` JSON 控制帧。
 * @param data - 入站 WebSocket 帧数据。
 * @param isBinary - `ws` 传入的二进制标记。
 * @returns 提取到的非空 `responseId`；非有效控制帧时返回 `undefined`。
 */
export function parsePlaybackDrainedFrame(data: unknown, isBinary?: boolean): string | undefined {
  let raw: string | undefined
  if (typeof data === 'string') {
    raw = data
  } else if (isBinary === false) {
    raw = audioBuffer(data)?.toString('utf8')
  } else if (isBinary === undefined && Buffer.isBuffer(data) && data.length >= 16 && data.length <= 512 && data[0] === 0x7b) {
    raw = data.toString('utf8')
  }
  if (raw === undefined) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const record = parsed as Record<string, unknown>
  if (record.type !== 'playback-drained') return undefined
  return typeof record.responseId === 'string' && record.responseId.trim().length > 0
    ? record.responseId.trim()
    : undefined
}

/**
 * 构造写入会话级 `pluginState` 域的实时语音状态快照。
 * @param input - 提供方类型、当前通话相位、会话 ID、是否由 Session 独占口播及活跃工作状态。
 * @returns 规范化的状态域载荷对象。
 */
export function buildVoiceDomainState(input: {
  readonly provider: VoiceProviderKind
  readonly phase: LivePhase
  readonly sessionId: string
  readonly sessionOwned: boolean
  readonly hasActiveWork: boolean
}): VoiceDomainState {
  const domainPhase: LivePhase = input.phase === 'speaking'
    ? (input.hasActiveWork ? 'working' : 'listening')
    : input.phase
  return {
    active: true,
    provider: input.provider,
    phase: domainPhase,
    sessionId: input.sessionId,
    ...(input.sessionOwned
      ? { mode: 'session-owned' as const, spokenGuidance: VOICE_SESSION_SUMMARY_GUIDANCE }
      : {}),
  }
}

/**
 * 计算用户持续说话活动对连续识别窗口造成的剩余延迟毫秒数（不超过硬上限）。
 * @param input - 当前待提交识别文本、首段观察时间戳、话语停顿时间戳、活跃麦克风活动时间与窗口参数。
 * @returns 需要继续等待的毫秒数；`<= 0` 时表示应立即提交。
 */
export function computeVoiceContinuationRemainingMs(input: {
  readonly observedAt: number
  readonly firstObservedAt?: number
  readonly speechStoppedAt: number | undefined
  readonly inputSpeechActivityAt: number | undefined
  readonly hasOpenSpeechItem: boolean
  readonly turnContinuationMs: number
  readonly now?: number
}): number {
  if (input.inputSpeechActivityAt === undefined) return 0
  const localResume = input.speechStoppedAt !== undefined && input.inputSpeechActivityAt > input.speechStoppedAt
  if (!input.hasOpenSpeechItem && !localResume) return 0
  const anchor = input.firstObservedAt ?? input.observedAt
  const maxDeadline = anchor + Math.max(input.turnContinuationMs * 2, VOICE_CONTINUATION_MAX_MS)
  const rawDeadline = input.inputSpeechActivityAt + input.turnContinuationMs
  const deadline = Math.min(rawDeadline, maxDeadline)
  return deadline - (input.now ?? Date.now())
}

/**
 * 通过 `goals` 准入服务暂存票据并将语音用户消息以 `steer` 或 `followup` 注入 Agent。
 * @param input - 宿主上下文、Agent、消息体、会话 ID 与路由失败回调。
 * @returns 投递成功返回 `true`，失败时已完成撤销与失败回调并返回 `false`。
 */
export function admitAndEnqueueVoiceMessage(input: {
  readonly hostCtx: Context | undefined
  readonly agent: Agent
  readonly sessionId: string
  readonly message: UserMessage
  readonly onError: (errorMessage: string) => void
}): boolean {
  const goals = lookupGoals(input.hostCtx) ?? lookupGoals(input.agent.ctx)
  const admission = goals?.openHostPromptAdmission?.('voice', brandString<SessionId>(input.sessionId))
  let ticket: VoiceGoalPromptTicket | undefined
  let committed = false
  try {
    ticket = admission?.stage(input.agent, input.message)
    if (liveWorkRoute(input.agent.status) === 'steer' && readOpenTurnNumber(input.hostCtx, input.agent) !== undefined) {
      input.agent.steer(input.message)
    } else {
      input.agent.followup(input.message)
    }
    ticket?.commit()
    committed = true
    return true
  } catch (error) {
    input.onError(error instanceof Error ? error.message : String(error))
    return false
  } finally {
    if (!committed) ticket?.revoke()
  }
}

/**
 * 挂载并桥接 `ws` WebSocket 或 Node 双工流与语音会话的 PCM16/控制帧收发通道。
 * @param input - 目标 socket、控制帧解析、PCM16 入站回调与关闭分离通知。
 * @returns 分离通道并移除事件监听器的清理函数。
 */
export function attachAudioSocketBridge(input: {
  readonly socket: Duplex | WebSocket
  readonly onDrainedFrame: (responseId: string) => void
  readonly onPcmFrame: (pcm16: Buffer) => void
  readonly onClose: (transport: AudioSocket) => void
}): { readonly transport: AudioSocket; detach(): void } {
  const transport: AudioSocket = input.socket
  const messageLike = typeof transport.send === 'function'
  const eventName = messageLike ? 'message' : 'data'
  const onData = (data: unknown, isBinary?: boolean): void => {
    const drainedId = parsePlaybackDrainedFrame(data, isBinary)
    if (drainedId !== undefined) {
      input.onDrainedFrame(drainedId)
      return
    }
    if (typeof data === 'string' || isBinary === false) return
    const pcm16 = audioBuffer(data)
    if (pcm16 === undefined || pcm16.length === 0) return
    input.onPcmFrame(pcm16)
  }
  const onClose = (): void => {
    input.onClose(transport)
  }
  transport.on(eventName, onData)
  transport.once('close', onClose)
  return {
    transport,
    detach() {
      transport.off(eventName, onData)
      transport.off('close', onClose)
    },
  }
}

/**
 * 管理非 `sessionOwned` 通话在记忆更新后的防抖 `session.update` 指令串行刷新。
 */
export class InstructionRefreshCoordinator {
  private chain: Promise<void> = Promise.resolve()
  private timer: ReturnType<typeof setTimeout> | undefined
  private pending: { promise: Promise<void>; resolve: () => void } | undefined
  private lastSent: string | undefined

  constructor(
    private readonly options: {
      readonly initialInstructions: string | undefined
      readonly canSend: () => boolean
      readonly build: (() => string | Promise<string>) | undefined
      readonly sendUpdate: (instructions: string) => void
    },
  ) {
    this.lastSent = options.initialInstructions
  }

  /**
   * 安排一次防抖的指令重建与下发，并在与上次相同时跳过发送。
   * @returns 当本批防抖刷新完成后兑现的 Promise。
   */
  refresh(): Promise<void> {
    if (!this.options.canSend() || this.options.build === undefined) {
      return Promise.resolve()
    }
    const build = this.options.build
    if (this.pending === undefined) {
      let resolvePending!: () => void
      const promise = new Promise<void>((resolve) => {
        resolvePending = resolve
      })
      this.pending = { promise, resolve: resolvePending }
    }
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      const currentPending = this.pending
      this.pending = undefined
      const run = this.chain.then(async () => {
        if (!this.options.canSend()) return
        const next = await build()
        if (!this.options.canSend()) return
        if (next === this.lastSent) return
        this.lastSent = next
        this.options.sendUpdate(next)
      }).catch(() => {
        // Transient instruction builders must not tear down an active call.
      }).finally(() => {
        currentPending?.resolve()
      })
      this.chain = run
    }, INSTRUCTION_REFRESH_DEBOUNCE_MS)
    this.timer.unref()
    return this.pending.promise
  }

  /** 清除尚未触发的防抖定时器并立即释放等待中的刷新 Promise。 */
  clear(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    const current = this.pending
    if (current !== undefined) {
      this.pending = undefined
      current.resolve()
    }
  }
}

/**
 * 集中管理单路实时通话轮次时延追踪、话语序号分配与里程碑日志记录。
 */
export class VoiceTraceTracker {
  private readonly turnTraces = new Map<number, VoiceTurnTrace>()
  readonly byMessageId = new Map<string, VoiceTurnTrace>()
  readonly bySessionTurn = new Map<number, VoiceTurnTrace>()
  private readonly marks = new Set<string>()
  private traceTurnSeq = 0
  private utteranceSeq = 0
  activeUtterance: ActiveUtterance | undefined

  constructor(
    private readonly meta: {
      readonly callId: string
      readonly t0: number
      readonly mode: () => 'session' | 'omni'
    },
  ) {}

  /**
   * 分配并激活一条新的用户话语状态及其轮次追踪记录。
   * @param startedAt - 话语起点时间戳。
   * @returns 新建的 `ActiveUtterance` 对象。
   */
  createUtterance(startedAt = Date.now()): ActiveUtterance {
    const trace = this.createTrace(startedAt)
    const utterance: ActiveUtterance = {
      id: ++this.utteranceSeq,
      startedAt,
      dispatched: false,
      hasAsrFinal: false,
      hasToolDelegation: false,
      trace,
    }
    this.activeUtterance = utterance
    return utterance
  }

  /**
   * 分配一条新的有界轮次追踪记录（最多保留 64 轮）。
   * @param startedAt - 起点时间戳。
   * @returns 新建的 `VoiceTurnTrace`。
   */
  createTrace(startedAt = Date.now()): VoiceTurnTrace {
    const turn = ++this.traceTurnSeq
    const trace: VoiceTurnTrace = { turn, createdAt: startedAt, startedAt }
    setInBoundedMap(this.turnTraces, turn, trace, 64)
    return trace
  }

  /**
   * 标记当前轮次工具执行完成并记录 `tools_done` 日志。
   * @param trace - 目标追踪对象。
   * @param now - 可选完成时间戳。
   */
  markToolsDone(trace: VoiceTurnTrace | undefined, now = Date.now()): void {
    markTraceToolsDone({
      callId: this.meta.callId,
      mode: this.meta.mode(),
      t0: this.meta.t0,
      trace,
      now,
    })
  }

  /**
   * 输出一条与当前通话和轮次关联的时延追踪日志。
   * @param trace - 目标追踪对象。
   * @param stage - 追踪阶段名。
   * @param at - 可选事件时间戳。
   * @param extras - 可选附加键值标签数组。
   */
  logTrace(trace: VoiceTurnTrace, stage: string, at = Date.now(), extras: readonly string[] = []): void {
    logVoiceTrace({
      callId: this.meta.callId,
      mode: this.meta.mode(),
      t0: this.meta.t0,
      trace,
      stage,
      at,
      extras,
    })
  }

  /**
   * 记录单次通话生命周期里程碑耗时日志（同名标签仅输出一次）。
   * @param label - 里程碑标签名。
   */
  mark(label: string): void {
    if (this.marks.has(label)) return
    this.marks.add(label)
    console.log(`[avenlo-voice] +${Date.now() - this.meta.t0}ms ${label}`)
  }

  /** 在通话关闭时清空全部追踪映射与当前话语引用。 */
  clear(): void {
    this.turnTraces.clear()
    this.byMessageId.clear()
    this.bySessionTurn.clear()
    this.activeUtterance = undefined
  }
}

/**
 * 等待异步链表在指定超时内排空；超时后立即放行而不阻塞通话关闭。
 * @param promise - 待等待排空的异步链。
 * @param timeoutMs - 超时时间（毫秒）。
 * @returns 排空完成或超时后兑现的 Promise。
 */
export async function drainWithTimeout(promise: Promise<void>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timer = undefined
          resolve()
        }, timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * 在新 UI 订阅者接入时同步回放当前通话就绪态、静默态、相位、转写、用量与任务回执。
 * @param listener - 新注册的 UI 事件回调。
 * @param snapshot - 当前会话状态快照。
 */
export function replayLiveUiSnapshot(
  listener: (event: LiveUiEvent) => void,
  snapshot: {
    readonly ready: boolean
    readonly silent: boolean
    readonly phase: LivePhase
    readonly lastTranscript: LiveTranscript | undefined
    readonly lastReplyTextOnly: boolean
    readonly lastUsage: { readonly source: LiveUsageSource; readonly metrics: readonly LiveUsageMetric[] } | undefined
    readonly receipts: readonly LiveTaskReceipt[]
  },
): void {
  if (snapshot.ready) listener({ type: 'ready' })
  listener({ type: 'silent', silent: snapshot.silent })
  listener({ type: 'phase', phase: snapshot.phase })
  if (snapshot.lastTranscript) listener({ type: 'transcript', transcript: snapshot.lastTranscript })
  if (snapshot.lastReplyTextOnly) listener({ type: 'reply-text-only' })
  if (snapshot.lastUsage) listener({ type: 'usage', source: snapshot.lastUsage.source, metrics: snapshot.lastUsage.metrics })
  for (const receipt of snapshot.receipts) {
    listener({ type: 'task-receipt', receipt })
  }
}

/**
 * 协调搭子显式静默态与事件通知间的去重、回落与状态变化通知。
 */
export class CompanionSilenceTracker {
  private lastSilent: boolean | undefined
  private eventMuted: boolean | undefined

  constructor(
    private readonly hostCtx: Context | undefined,
    private readonly sessionId: string,
  ) {}

  /**
   * 响应 `avenlo/silent-changed` 事件并立即触发静默状态同步。
   * @param silent - 事件宣告的最新静默状态。
   * @param onBecameSilent - 由非静默转入静默或需切断播报时调用的回调。
   * @param onChanged - 静默布尔值发生变化时调用的 UI 通知回调。
   * @param hasActivePlaybackOrDrain - 判断当前是否仍在播报或排空的回调。
   */
  applySilentEvent(
    silent: boolean,
    hasActivePlaybackOrDrain: () => boolean,
    onBecameSilent: () => void,
    onChanged: (next: boolean) => void,
  ): void {
    const companionRegistered = typeof this.hostCtx?.get === 'function'
      && this.hostCtx.get('avenloCompanion') !== undefined
    if (!companionRegistered || isCompanionMuted(this.hostCtx, this.sessionId) !== silent) {
      this.eventMuted = silent
    } else {
      this.eventMuted = undefined
    }
    this.sync(hasActivePlaybackOrDrain, onBecameSilent, onChanged)
  }

  /**
   * 同步当前有效静默态并在新进入静默或仍有残留播报时执行切断回调。
   * @param hasActivePlaybackOrDrain - 判断当前是否仍在播报或排空的回调。
   * @param onBecameSilent - 进入静默时中断播报的回调。
   * @param onChanged - 静默状态变化时向外发送事件的回调。
   * @returns 当前最终生效的静默状态。
   */
  sync(
    hasActivePlaybackOrDrain: () => boolean,
    onBecameSilent: () => void,
    onChanged: (next: boolean) => void,
  ): boolean {
    const silent = this.effectiveMuted()
    const active = hasActivePlaybackOrDrain()
    if (this.lastSilent !== silent || (silent && active)) {
      const previousSilent = this.lastSilent
      const becameSilent = silent && (previousSilent === false || active)
      this.lastSilent = silent
      if (becameSilent) onBecameSilent()
      if (previousSilent !== silent) onChanged(silent)
    }
    return silent
  }

  private effectiveMuted(): boolean {
    const fromCompanion = isCompanionMuted(this.hostCtx, this.sessionId)
    if (this.eventMuted !== undefined) {
      const companionRegistered = typeof this.hostCtx?.get === 'function'
        && this.hostCtx.get('avenloCompanion') !== undefined
      if (companionRegistered && fromCompanion === this.eventMuted) {
        this.eventMuted = undefined
        return fromCompanion
      }
      return this.eventMuted
    }
    return fromCompanion
  }
}

/**
 * 缓冲并定时合并静默窗口内的连续 ASR 定稿与实时委托输入。
 */
export class VoiceInputBuffer {
  /** 待合句提交的最终识别文本及可选委托草稿。 */
  pending: PendingVoiceInput | undefined
  /** 当前合并窗口内首条定稿识别文本的观察时间戳（后续追加段不覆盖）。 */
  firstObservedAt: number | undefined
  /** 当前正在进行的 ASR 语音段标识；若提供方未给出标识则为 `null`。 */
  speechItem: string | null | undefined
  /** 最近检测到有效说话能量或进展事件的毫秒时间戳。 */
  speechActivityAt: number | undefined
  /** 最近一条语音段的提供方标识。 */
  lastSegmentId: string | undefined
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(
    private readonly options: {
      readonly t0: number
      readonly turnContinuationMs: number
      readonly isTerminated: () => boolean
      readonly getSpeechStoppedAt: () => number | undefined
      readonly onCommit: (pending: PendingVoiceInput) => void
    },
  ) {}

  /** 仅取消当前等待中的合句定时器，保留待提交载荷。 */
  cancelTimer(): void {
    clearTimeout(this.timer)
    this.timer = undefined
  }

  /** 清空全部待提交缓存、说话状态与定时器。 */
  clear(): void {
    this.cancelTimer()
    this.pending = undefined
    this.firstObservedAt = undefined
    this.speechItem = undefined
    this.speechActivityAt = undefined
    this.lastSegmentId = undefined
  }

  /** 立即清空状态并提交当前暂存的语音输入。 */
  flushNow(): void {
    this.cancelTimer()
    const current = this.pending
    if (current === undefined || this.options.isTerminated()) return
    this.pending = undefined
    this.firstObservedAt = undefined
    this.speechItem = undefined
    this.speechActivityAt = undefined
    this.options.onCommit(current)
  }

  /**
   * 设定或重置合句等待定时器，并在检测到持续人声能量时动态顺延截止时间。
   * @param delayMs - 本轮期望静默等待毫秒数。
   */
  settle(delayMs: number): void {
    this.cancelTimer()
    if (this.firstObservedAt === undefined && this.pending?.final !== undefined) {
      this.firstObservedAt = this.pending.final.observedAt
    }
    this.timer = setTimeout(() => {
      this.timer = undefined
      const current = this.pending
      if (current === undefined || this.options.isTerminated()) return
      if (current.final !== undefined) {
        const anchor = this.firstObservedAt ?? current.final.observedAt
        const remaining = computeVoiceContinuationRemainingMs({
          observedAt: current.final.observedAt,
          firstObservedAt: anchor,
          speechStoppedAt: this.options.getSpeechStoppedAt(),
          inputSpeechActivityAt: this.speechActivityAt,
          hasOpenSpeechItem: this.speechItem !== undefined,
          turnContinuationMs: this.options.turnContinuationMs,
        })
        if (remaining > 0) {
          console.log(`[avenlo-voice] +${Date.now() - this.options.t0}ms active speech extends continuation by ${remaining}ms`)
          this.settle(remaining)
          return
        }
      }
      this.speechItem = undefined
      this.speechActivityAt = undefined
      this.pending = undefined
      this.firstObservedAt = undefined
      this.options.onCommit(current)
    }, delayMs)
  }
}
