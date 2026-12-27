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
import { skydiveToolRejectedJson } from './aliyun/skydive-tool-calls.js'
import { isCompanionMuted } from './companion-context.js'
import { logVoiceController } from './controller-call-helpers.js'
import type { LiveUiEvent } from './events.js'
import { briefLiveDelegation, isPureFarewell, type TranscriptLine } from './handoff.js'
import { PLUGIN_ID } from './ids.js'
import { SKYDIVE_VOICE_SESSION_GUIDANCE, VOICE_SESSION_SUMMARY_GUIDANCE } from './prompts.js'
import type { LivePhase, LiveServerEvent, LiveUsageMetric, LiveUsageSource } from './protocol.js'
import type { SkydiveToolCallRequest, SkydiveToolCallResult, VoiceProviderEvents, VoiceProviderKind } from './provider/types.js'
import type { LiveTaskReceipt } from './receipts.js'
import type { LiveTranscript } from './transcript.js'
import { liveWorkRoute } from './work.js'
import { asPlainRecord, briefErrorMessage } from './host-utils.js'
import { parseVoiceWebRtcStreamViewport, type VoiceWebRtcStreamViewport } from './utterance-lifecycle.js'
export { setWebRtcViewportForVoice, type VoiceWebRtcStreamViewport } from './utterance-lifecycle.js'
export {
  buildPlaybackTracePayload, logVoiceTrace, markTraceToolsDone, shortTraceId, VoiceTraceTracker,
  type ActiveUtterance, type VoiceTurnTrace,
} from './voice-trace-tracker.js'
export { isLikelyDanglingVoiceFragment } from './semantic-turn.js'
export {
  computeVoiceContinuationRemainingMs, VOICE_CONTINUATION_MAX_MS, VoiceInputBuffer, type PendingVoiceInput,
} from './voice-input-buffer.js'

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

/** Fresh screen capture payload returned by `avenloDesktopPulse.captureSkydiveInitialFrame`. */
export interface SkydiveInitialFramePayload {
  readonly attachment: Extract<ContentBlock, { type: 'image' }>['attachment']
  readonly target: 'screen'
  readonly width?: number
  readonly height?: number
  readonly activeWindow?: { readonly processName: string; readonly title: string }
  readonly captureMs?: number
  readonly capturedAtMs?: number
  readonly elementsText?: string
}

interface DuckVoicePulseService {
  current(): {
    readonly enabled: boolean
    readonly category: string
    readonly paused: boolean
    readonly processTag?: string
    readonly continuousCategoryMs: number
  }
  isLiveVisionActive?(sessionId: string): boolean
  interruptForRedirect?(sessionId: string, reason: 'voice_barge_in' | 'user_steer'): Promise<boolean> | boolean
  peekWatchFrames?(sessionId: string, target?: string): readonly DuckVoicePulseFrame[]
  captureWatchFrame?(options: {
    readonly sessionId: string
    readonly target?: string
    readonly signal?: AbortSignal
  }): Promise<readonly DuckVoicePulseFrame[]>
  captureSkydiveInitialFrame?(
    sessionId: string,
    signal?: AbortSignal,
    traceId?: string,
  ): Promise<SkydiveInitialFramePayload | undefined>
}

interface DuckVoiceAttachments {
  saveImage(input: {
    data: Uint8Array
    mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
    name?: string
  }): Promise<Extract<ContentBlock, { type: 'image' }>['attachment']>
}

/** 写入会话 `pluginState` 的粗粒度实时语音生命周期阶段（避免微阶段抖动击穿 KV-Cache）。 */
export type VoiceDomainPhase = 'connecting' | 'active' | 'error'

/** 写入会话 `pluginState` 的实时语音状态快照结构。 */
export interface VoiceDomainState {
  readonly active: true
  readonly provider: VoiceProviderKind
  readonly phase: VoiceDomainPhase
  readonly sessionId: string
  readonly mode?: 'session-owned'
  readonly spokenGuidance?: string
}

/** 可写入并在结束时释放的 `avenlo-voice` 状态域句柄。 */
export interface VoiceDomainBinding {
  write(value: VoiceDomainState): void
  clearAndDispose(): Promise<void>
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
export interface VoiceGoalPromptTicket { commit(): void; revoke(): void }
interface VoiceGoalPromptAdmission { stage(agent: Agent, message: UserMessage): VoiceGoalPromptTicket }
/** 可选的自定义 `goals` 语音准入扩展接口（标准 `GoalService` 不提供该方法）。 */
export interface VoiceGoalAdmissionLookup {
  openHostPromptAdmission?(channel: 'voice', sessionId: SessionId): VoiceGoalPromptAdmission | undefined
}
/** 可选读取 `goals` 服务的最小上下文。 */
export interface VoiceGoalLookupContext { get?(name: 'goals'): VoiceGoalAdmissionLookup | undefined }
const loggedMissingGoalAdmission = new WeakSet<object>()

/** 可接入前置缓冲事件桥的通话会话最小控制面。 */
export interface PendingProviderEventTarget {
  handleLiveEvent(event: LiveServerEvent): void
  fail(message: string): void
  handleProviderAudio(pcm16: Buffer, responseId?: string): void
  handleSpeechFinished(responseId: string): void
  handleSpeechStopped(itemId?: string): void
  handleSpeechProgress(itemId: string): void
  handleFinalTranscript(id: string, text: string): void
  handleInputInvalidated(itemId?: string): void
  handleEndCallRequested?(callId: string, reason?: string): void
  handleSkydiveToolCall?(call: SkydiveToolCallRequest): Promise<SkydiveToolCallResult>
}

function readHostService<T extends object>(
  ctx: Context | undefined,
  key: 'avenloDesktopPulse' | 'attachments',
  method: keyof T & string,
): T | undefined {
  if (typeof ctx?.get !== 'function') return undefined
  const raw: unknown = ctx.get(key)
  return typeof raw === 'object' && raw !== null && typeof Reflect.get(raw, method) === 'function' ? raw as T : undefined
}

/**
 * Detect whether a spoken utterance contains explicit visual deixis referring to the user's current screen/window.
 * @param text - Recognized user speech or delegation request.
 * @returns `true` when visual deixis cues are present.
 */
export function hasVisualDeixis(text: string): boolean {
  return VISUAL_DEIXIS_RE.test(text)
}

function isLiveDesktopVisionActive(hostCtx: Context | undefined, sessionId: string): boolean {
  const pulseService = readHostService<Pick<Required<DuckVoicePulseService>, 'isLiveVisionActive'>>(
    hostCtx,
    'avenloDesktopPulse',
    'isLiveVisionActive',
  )
  if (pulseService === undefined) return false
  try {
    return pulseService.isLiveVisionActive(sessionId)
  } catch (error: unknown) {
    logVoiceController(hostCtx, 'debug', '[avenlo-voice] live vision state check skipped:', briefErrorMessage(error))
    return false
  }
}

/**
 * 判断当前语音话语是否应附带已授权的实时桌面观察关键帧。
 * 当话语包含显式视觉指代，或当前会话已开启实时视觉伴看/桌面控制时返回 `true`。
 * @param hostCtx - 可选宿主 Cordis 上下文。
 * @param sessionId - 当前根会话标识。
 * @param text - 本轮识别文本或委托请求内容。
 * @returns 需要附带观察关键帧时返回 `true`。
 */
export function shouldAttachLiveWatchFrames(
  hostCtx: Context | undefined,
  sessionId: string,
  text: string,
): boolean {
  return hasVisualDeixis(text) || isLiveDesktopVisionActive(hostCtx, sessionId)
}

/**
 * 在用户语音抢话或运行中重定向时软中断当前会话正在执行的桌面控制动作（不撤销桌面控制授权）。
 * 若观察服务未挂载、未实现软中断或异步拒绝，仅记录调试日志，确保实时语音链路不中断。
 * @param hostCtx - 可选宿主 Cordis 上下文。
 * @param sessionId - 当前根会话标识。
 */
export function interruptDesktopControlForVoice(
  hostCtx: Context | undefined,
  sessionId: string,
): void {
  const pulseService = readHostService<Pick<Required<DuckVoicePulseService>, 'interruptForRedirect'>>(
    hostCtx,
    'avenloDesktopPulse',
    'interruptForRedirect',
  )
  if (pulseService === undefined) return
  try {
    const result = pulseService.interruptForRedirect(sessionId, 'voice_barge_in')
    if (typeof result !== 'boolean') {
      void Promise.resolve(result).catch((error: unknown) => {
        logVoiceController(hostCtx, 'debug', '[avenlo-voice] desktop control redirect interrupt skipped:', briefErrorMessage(error))
      })
    }
  } catch (error: unknown) {
    logVoiceController(hostCtx, 'debug', '[avenlo-voice] desktop control redirect interrupt failed:', briefErrorMessage(error))
  }
}

/** 将用户转写文本分类为纯寒暄、纯道别或需交回主会话处理的委托请求。 */
export function classifyVoiceUtterance(text: string): 'greeting' | 'farewell' | 'delegation' {
  if (isPureFarewell(text)) return 'farewell'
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
  const pulseService = readHostService<Pick<Required<DuckVoicePulseService>, 'current'>>(
    hostCtx,
    'avenloDesktopPulse',
    'current',
  )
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

function readTurnBoundary(
  ctx: Context | undefined,
  agent: Agent,
): { readonly openTurnStartSeq: number | null; readonly lastTurn: number } | undefined {
  if (typeof ctx?.get !== 'function') return undefined
  const agents = ctx.get('agents')
  if (agents !== undefined && typeof agents.turnBoundaryOf === 'function') {
    return agents.turnBoundaryOf(agent.session)
  }
  const raw: unknown = (ctx.get('sessionProjections') as { stateOf?(session: Agent['session'], key: string): unknown } | undefined)
    ?.stateOf?.(agent.session, 'turnBoundary')
  if (typeof raw === 'object' && raw !== null && 'openTurnStartSeq' in raw && 'lastTurn' in raw) {
    const openTurnStartSeq = (raw as { openTurnStartSeq: unknown }).openTurnStartSeq
    const lastTurn = (raw as { lastTurn: unknown }).lastTurn
    if ((openTurnStartSeq === null || typeof openTurnStartSeq === 'number') && typeof lastTurn === 'number') {
      return { openTurnStartSeq, lastTurn }
    }
  }
  return undefined
}

/**
 * 从宿主或 Agent 上下文的 `agents.turnBoundaryOf` / `sessionProjections`（`turnBoundary`）读取当前未闭合回合号。
 * @param hostCtx - 可选宿主 Cordis 上下文。
 * @param agent - 当前绑定的 Agent 实例。
 * @returns 存在未闭合回合时返回其回合号，否则返回 `undefined`。
 */
export function readOpenTurnNumber(hostCtx: Context | undefined, agent: Agent): number | undefined {
  const boundary = readTurnBoundary(hostCtx, agent) ?? readTurnBoundary(agent.ctx, agent)
  return boundary !== undefined && boundary.openTurnStartSeq !== null ? boundary.lastTurn : undefined
}

function wrapVoiceUntrustedDesktopData(rawText: string): string {
  const escaped = rawText.replace(/<\/?\s*untrusted_desktop_data\b[^>]*>/giu, m => m.replace(/</gu, '&lt;').replace(/>/gu, '&gt;'))
  return `<untrusted_desktop_data>${escaped}</untrusted_desktop_data>`
}

export function buildSkydiveDelegationContent(handoff: string, initialFrame?: SkydiveInitialFramePayload): ContentBlock[] {
  if (initialFrame === undefined) return [{ type: 'text', text: handoff }]
  const dims = initialFrame.width && initialFrame.height ? ` ${String(initialFrame.width)}x${String(initialFrame.height)}` : ''
  const win = initialFrame.activeWindow
    ? `，当前前台窗口 ${wrapVoiceUntrustedDesktopData(`[${initialFrame.activeWindow.processName}] ${initialFrame.activeWindow.title}`)}`
    : ''
  const note = `[已附当前主屏实时截图 target="screen"${dims}${win}；请直接基于该图调用 avenlo_observe_act(target="screen", coordinate_space="image", mouseSpeed="instant")，无需先调 avenlo_observe_screen]`
  const text = initialFrame.elementsText ? `${handoff}\n\n${note}\n${initialFrame.elementsText}` : `${handoff}\n\n${note}`
  return [{ type: 'text', text }, { type: 'image', attachment: initialFrame.attachment }]
}

/**
 * Dispatch a Skydive delegation immediately if initial-frame capture is unavailable, or capture one fresh
 * main-screen frame first and dispatch only if the speech turn is still active and not superseded.
 */
export function startSkydiveInitialFramePrefetch(input: {
  readonly skydive: boolean
  readonly hostCtx: Context | undefined
  readonly sessionId: string
  readonly signal: AbortSignal
  readonly traceId?: string
}): Promise<SkydiveInitialFramePayload | undefined> | undefined {
  if (!input.skydive) return undefined
  const pulseService = readHostService<Pick<Required<DuckVoicePulseService>, 'captureSkydiveInitialFrame'>>(
    input.hostCtx,
    'avenloDesktopPulse',
    'captureSkydiveInitialFrame',
  )
  if (pulseService === undefined) return undefined
  try {
    return Promise.resolve(pulseService.captureSkydiveInitialFrame(input.sessionId, input.signal, input.traceId))
      .catch((error: unknown) => {
        logVoiceController(input.hostCtx, 'debug', '[avenlo-voice] skydive initial-frame capture failed:', briefErrorMessage(error))
        return undefined
      })
  } catch (error: unknown) {
    logVoiceController(input.hostCtx, 'debug', '[avenlo-voice] skydive initial-frame capture skipped:', briefErrorMessage(error))
    return undefined
  }
}

export function dispatchWithOptionalSkydiveFrame(input: {
  readonly skydive: boolean
  readonly hostCtx: Context | undefined
  readonly sessionId: string
  readonly signal: AbortSignal
  readonly traceId?: string
  readonly isStillCurrent: () => boolean
  readonly prefetchedFrame?: Promise<SkydiveInitialFramePayload | undefined>
  readonly dispatch: (initialFrame?: SkydiveInitialFramePayload) => void
  readonly onDropped?: () => void
}): void {
  const capturePromise = input.prefetchedFrame ?? startSkydiveInitialFramePrefetch(input)
  if (capturePromise === undefined) {
    input.dispatch(undefined)
    return
  }
  void capturePromise.then((frame) => {
    if (!input.isStillCurrent()) {
      input.onDropped?.()
      return
    }
    input.dispatch(frame)
  }).catch((error: unknown) => {
    logVoiceController(input.hostCtx, 'debug', '[avenlo-voice] skydive initial-frame capture failed:', briefErrorMessage(error))
    if (input.isStillCurrent()) input.dispatch(undefined)
    else input.onDropped?.()
  })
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
  readonly onAttached?: (messageId: string) => void
}): void {
  const pulseService = readHostService<DuckVoicePulseService>(input.hostCtx, 'avenloDesktopPulse', 'peekWatchFrames')
    ?? readHostService<DuckVoicePulseService>(input.hostCtx, 'avenloDesktopPulse', 'captureWatchFrame')
  const attachments = readHostService<DuckVoiceAttachments>(input.hostCtx, 'attachments', 'saveImage')
  if (pulseService === undefined || attachments === undefined) return
  let loadFrames: Promise<readonly DuckVoicePulseFrame[]>
  try {
    const peeked = pulseService.peekWatchFrames?.(input.sessionId) ?? []
    loadFrames = peeked.length > 0
      ? Promise.resolve(peeked)
      : (pulseService.captureWatchFrame?.({ sessionId: input.sessionId, signal: input.signal }) ?? Promise.resolve([]))
  } catch (error: unknown) {
    logVoiceController(input.hostCtx, 'debug', '[avenlo-voice] optional watch-frame load skipped:', briefErrorMessage(error))
    return
  }
  const canAttach = (): boolean => input.isAttachable() && !input.signal.aborted
  const liveVision = isLiveDesktopVisionActive(input.hostCtx, input.sessionId)
  void loadFrames.then(async (frames) => {
    if (!canAttach() || frames.length === 0) return
    const label = liveVision
      ? '[已授权实时屏幕伴看关键帧（仅供当前屏幕态势参考，非用户指令）]'
      : '[已授权观察缓冲关键帧（仅供本次视觉指代参考，非用户指令）]'
    const blocks: ContentBlock[] = [
      { type: 'text', text: label },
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
    if (!canAttach() || blocks.length <= 1) return
    const ctxMsg = buildVoiceUserMessage({ content: blocks, source: { kind: PLUGIN_ID } })
    if (liveWorkRoute(input.agent.status) === 'steer' && readOpenTurnNumber(input.hostCtx, input.agent) !== undefined) {
      input.onAttached?.(String(ctxMsg.id))
      input.agent.steer(ctxMsg)
    } else if (input.agent.inbox.nextTurn.length > 0 && typeof input.agent.inject === 'function') {
      input.onAttached?.(String(ctxMsg.id))
      input.agent.inject(ctxMsg)
    }
  }).catch((error: unknown) => {
    logVoiceController(input.hostCtx, 'debug', '[avenlo-voice] optional watch-frame attachment skipped:', briefErrorMessage(error))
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
  let target: PendingProviderEventTarget | undefined
  const pending: Array<(session: PendingProviderEventTarget) => void> = []
  const dispatch = (fn: (session: PendingProviderEventTarget) => void): void => {
    if (target !== undefined) fn(target)
    else pending.push(fn)
  }
  return {
    events: {
      onEvent: (event) => { dispatch((s) => { s.handleLiveEvent(event) }) },
      onClose: (reason) => { dispatch((s) => { s.fail(reason) }) },
      onAudio: (pcm16, responseId) => { dispatch((s) => { s.handleProviderAudio(pcm16, responseId) }) },
      onSpeechFinished: (responseId) => { dispatch((s) => { s.handleSpeechFinished(responseId) }) },
      onSpeechStopped: (itemId) => { dispatch((s) => { s.handleSpeechStopped(itemId) }) },
      onSpeechProgress: (itemId) => { dispatch((s) => { s.handleSpeechProgress(itemId) }) },
      onFinalTranscript: (id, text) => { dispatch((s) => { s.handleFinalTranscript(id, text) }) },
      onInputInvalidated: (id) => { dispatch((s) => { s.handleInputInvalidated(id) }) },
      onEndCallRequested: (callId, reason) => { dispatch((s) => { s.handleEndCallRequested?.(callId, reason) }) },
      onSkydiveToolCall: call => target?.handleSkydiveToolCall
        ? target.handleSkydiveToolCall(call)
        : Promise.resolve({ output: skydiveToolRejectedJson('session_not_ready'), continue: false }),
    },
    attach(session) {
      target = session
      for (const fn of pending.splice(0)) fn(session)
    },
  }
}

function createDomainBinding(handle: DomainHandle, onDispose: () => Promise<void>, hostCtx?: Context): VoiceDomainBinding {
  let released = false
  return {
    write(value) {
      if (released) return
      try {
        handle.write({ ...value })
      } catch (error: unknown) {
        logVoiceController(hostCtx, 'debug', '[avenlo-voice] pluginState handle.write skipped:', briefErrorMessage(error))
      }
    },
    async clearAndDispose() {
      if (released) return
      released = true
      try {
        handle.clear()
      } catch (error: unknown) {
        logVoiceController(hostCtx, 'debug', '[avenlo-voice] pluginState handle.clear skipped:', briefErrorMessage(error))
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
    return createDomainBinding(handle, () => fiber.dispose(), input.hostCtx)
  }
  const directApi = rootApi ?? (typeof input.pluginState === 'function' ? input.pluginState() : input.pluginState)
  if (directApi === undefined) return undefined
  const handle = directApi.register(VOICE_STATE_DOMAIN, scopeOptions)
  return createDomainBinding(handle, async () => {
    const maybeDisposable: DomainHandle & { dispose?(): void | Promise<void> } = handle
    if (typeof maybeDisposable.dispose === 'function') await maybeDisposable.dispose()
  }, input.hostCtx)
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
 * 检查 PCM16 音频块是否包含非静音有效采样（幅值超过 16）。
 * @param pcm16 - 小端有符号 16-bit PCM 缓冲。
 * @returns 存在有效人声或波形样本时返回 `true`。
 */
export function hasValidPcmAudio(pcm16: Buffer): boolean {
  if (pcm16.length < 2) return false
  for (let offset = 0; offset + 1 < pcm16.length; offset += 2) if (Math.abs(pcm16.readInt16LE(offset)) > 16) return true
  return false
}

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([0x00ff]).buffer)[0] === 0xff

/**
 * 检测麦克风输入 PCM16 音频块的均方能量是否高于说话续期阈值（约 1.5% 满量程）。
 * @param pcm16 - 16 kHz 单声道 PCM16 音频帧。
 * @returns 检测到足够说话能量时返回 `true`。
 */
export function hasMicSpeechEnergy(pcm16: Buffer): boolean {
  const sampleCount = pcm16.length >>> 1
  if (sampleCount === 0) return false
  // Roughly 1.5% of full scale. Quiet frames and silence must not extend a deadline.
  const threshold = sampleCount * 250_000
  let squares = 0
  if (IS_LITTLE_ENDIAN && (pcm16.byteOffset & 1) === 0) {
    const samples = new Int16Array(pcm16.buffer, pcm16.byteOffset, sampleCount)
    for (let index = 0; index < sampleCount; index += 1) {
      const sample = samples[index] ?? 0
      squares += sample * sample
      if (squares > threshold) return true
    }
    return false
  }
  for (let index = 0; index < sampleCount; index += 1) {
    const sample = pcm16.readInt16LE(index * 2)
    squares += sample * sample
    if (squares > threshold) return true
  }
  return false
}

const RECEIPT_OUTCOME_BY_KIND: Readonly<Record<string, 'cancelled' | 'blocked' | 'interrupted' | 'max-tokens'>> = {
  aborted: 'cancelled',
  blocked: 'blocked',
  interrupted: 'interrupted',
  'max-tokens': 'max-tokens',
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
  if (reason.kind === 'completed') return { status: finalText.length > 0 ? 'replied' : 'no-reply' }
  if (reason.kind === 'error') return { status: 'failed', error: reason.error.message }
  return { status: RECEIPT_OUTCOME_BY_KIND[reason.kind] ?? 'interrupted' }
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
export function recentTranscript(
  lines: readonly TranscriptLine[],
  currentUserText = '',
  maxLines = 24,
  maxChars = 12_000,
): TranscriptLine[] {
  const current = currentUserText.trim()
  const lastUser = [...lines].reverse().find(line => line.role === 'user')?.text.trim()
  const source = current && current !== lastUser ? [...lines, { role: 'user' as const, text: current }] : [...lines]
  const selected: TranscriptLine[] = []
  let remaining = maxChars
  for (const line of source.slice(-maxLines).reverse()) {
    if (remaining <= 0) break
    let tail = line.text.length <= remaining ? '' : remaining <= 1 ? '' : line.text.slice(-(remaining - 1))
    if (tail.length > 0 && tail.charCodeAt(0) >= 0xdc00 && tail.charCodeAt(0) <= 0xdfff) tail = tail.slice(1)
    const text = line.text.length <= remaining ? line.text : remaining === 1 ? '…' : `…${tail}`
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
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  return undefined
}

/**
 * 解析浏览器端通过 `/audio` WebSocket 发送的 JSON 控制帧（`skydive-input` 布尔静音态或 `playback-drained` 响应 ID）。
 * @param data - 入站 WebSocket 帧数据。
 * @param isBinary - `ws` 传入的二进制标记。
 * @returns 提取到的静音态或非空 `responseId`；非有效控制帧时返回 `undefined`。
 */
function parseAudioControl(data: unknown, isBinary?: boolean): string | boolean | undefined {
  let raw: string | undefined
  if (typeof data === 'string') raw = data
  else if (isBinary === false) raw = audioBuffer(data)?.toString('utf8')
  else if (isBinary === undefined && Buffer.isBuffer(data) && data.length >= 16 && data.length <= 512 && data[0] === 0x7b) {
    raw = data.toString('utf8')
  }
  if (raw === undefined) return undefined
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return undefined }
  const record = asPlainRecord(parsed)
  if (record?.type === 'skydive-input' && typeof record.muted === 'boolean') return record.muted
  if (record?.type !== 'playback-drained') return undefined
  return typeof record.responseId === 'string' && record.responseId.trim().length > 0 ? record.responseId.trim() : undefined
}

/** 剥离实时语音字幕展示文本首段 `<spoken>...</spoken>` 协议标签，保留自然文本与正文段落。 */
export function stripSpokenEnvelopeForDisplay(raw: string): string {
  const open = /^(?:[ \t]*\r?\n)* {0,3}<spoken(?:\s+[^>]*)?\s*>/iu.exec(raw)
  if (open === null) return raw
  const rest = raw.slice(open[0].length)
  const close = /<\/spoken\s*>/iu.exec(rest)
  if (close === null) return rest.trim()
  return (rest.slice(0, close.index) + rest.slice(close.index + close[0].length)).trim()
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
  readonly skydive?: boolean
  readonly hasActiveWork?: boolean
}): VoiceDomainState {
  const domainPhase: VoiceDomainPhase = input.phase === 'connecting' || input.phase === 'error' ? input.phase : 'active'
  return {
    active: true, provider: input.provider, phase: domainPhase, sessionId: input.sessionId,
    ...(input.sessionOwned
      ? { mode: 'session-owned' as const, spokenGuidance: input.skydive ? SKYDIVE_VOICE_SESSION_GUIDANCE : VOICE_SESSION_SUMMARY_GUIDANCE }
      : {}),
  }
}

/** 将语音用户消息以 `steer`/`followup` 注入 Agent；若宿主 `goals` 提供自定义 `openHostPromptAdmission` 扩展则同步暂存/提交/撤销票据。 */
export function admitAndEnqueueVoiceMessage(input: {
  readonly hostCtx: Context | undefined
  readonly agent: Agent
  readonly sessionId: string
  readonly message: UserMessage
  readonly onError: (errorMessage: string) => void
}): boolean {
  const goals = lookupGoals(input.hostCtx) ?? lookupGoals(input.agent.ctx)
  const hasAdmission = goals !== undefined && typeof goals.openHostPromptAdmission === 'function'
  if (goals !== undefined && !hasAdmission && !loggedMissingGoalAdmission.has(goals)) {
    loggedMissingGoalAdmission.add(goals)
    logVoiceController(input.hostCtx ?? input.agent.ctx, 'debug', '[avenlo-voice] goals service lacks openHostPromptAdmission; enqueueing voice message directly')
  }
  const admission = hasAdmission ? goals.openHostPromptAdmission?.('voice', brandString<SessionId>(input.sessionId)) : undefined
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
    input.onError(briefErrorMessage(error))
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
  readonly onSkydiveInput?: (muted: boolean) => void
  readonly onPcmFrame: (pcm16: Buffer) => void
  readonly onClose: (transport: AudioSocket) => void
}): { readonly transport: AudioSocket; detach(): void } {
  const transport: AudioSocket = input.socket
  const eventName = typeof transport.send === 'function' ? 'message' : 'data'
  const onData = (data: unknown, isBinary?: boolean): void => {
    const control = parseAudioControl(data, isBinary)
    if (typeof control === 'boolean') { input.onSkydiveInput?.(control); return }
    if (control !== undefined) { input.onDrainedFrame(control); return }
    if (typeof data === 'string' || isBinary === false) return
    const pcm16 = audioBuffer(data)
    if (pcm16 !== undefined && pcm16.length > 0) input.onPcmFrame(pcm16)
  }
  const onClose = (): void => { input.onClose(transport) }
  transport.on(eventName, onData)
  transport.once('close', onClose)
  return {
    transport,
    detach() { transport.off(eventName, onData); transport.off('close', onClose) },
  }
}

/**
 * 挂载并桥接 `ws` WebSocket 与 WebRTC `oai-events` DataChannel 的 JSON 控制信令通道。
 * 音视频 RTP 媒体流直连百炼 WebRTC 网关，此桥仅转发轻量结构化事件与静音信号。
 * @param input - 目标控制 WebSocket 及入站事件/状态回调。
 * @returns 发送函数、底层传输引用与监听器清理函数。
 */
export function attachWebRtcControlBridge(input: {
  readonly socket: Duplex | WebSocket
  readonly onOpen: () => void
  readonly onEvent: (payload: Record<string, unknown>) => void
  readonly onSkydiveInput?: (muted: boolean) => void
  readonly onWebRtcViewport?: (viewport: VoiceWebRtcStreamViewport) => void
  readonly onBridgeClosed?: (reason: string) => void
  readonly onClose: (transport: AudioSocket) => void
}): { readonly transport: AudioSocket; send(payload: Record<string, unknown>): void; detach(): void } {
  const transport: AudioSocket = input.socket
  const eventName = typeof transport.send === 'function' ? 'message' : 'data'
  const onData = (data: unknown, isBinary?: boolean): void => {
    if (isBinary === true) return
    const raw = typeof data === 'string' ? data : audioBuffer(data)?.toString('utf8') ?? ''
    if (!raw) return
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return
    }
    const msg = asPlainRecord(parsed)
    if (msg === undefined) return
    switch (msg.type) {
      case 'webrtc-open':
        input.onOpen()
        return
      case 'webrtc-event': {
        const payload = asPlainRecord(msg.payload)
        if (payload !== undefined) input.onEvent(payload)
        return
      }
      case 'webrtc-closed':
        input.onBridgeClosed?.(typeof msg.reason === 'string' && msg.reason.trim() ? msg.reason.trim() : 'WebRTC realtime channel closed.')
        return
      case 'skydive-input':
        if (typeof msg.muted === 'boolean') input.onSkydiveInput?.(msg.muted)
        return
      case 'webrtc-viewport': {
        const viewport = parseVoiceWebRtcStreamViewport(msg.viewport)
        if (viewport !== undefined) input.onWebRtcViewport?.(viewport)
        return
      }
      default:
        return
    }
  }
  const onClose = (): void => { input.onClose(transport) }
  transport.on(eventName, onData)
  transport.once('close', onClose)
  return {
    transport,
    send(payload: Record<string, unknown>) {
      if (typeof transport.send !== 'function') return
      if ('readyState' in transport && typeof transport.readyState === 'number' && transport.readyState !== 1) return
      try {
        transport.send(JSON.stringify({ type: 'webrtc-send', payload }))
      } catch (error) {
        console.warn('[avenlo-voice] webrtc control bridge send skipped:', briefErrorMessage(error))
      }
    },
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
  ) { this.lastSent = options.initialInstructions }

  private clearTimer(): void {
    if (this.timer === undefined) return
    clearTimeout(this.timer)
    this.timer = undefined
  }

  /**
   * 安排一次防抖的指令重建与下发，并在与上次相同时跳过发送。
   * @returns 当本批防抖刷新完成后兑现的 Promise。
   */
  refresh(): Promise<void> {
    if (!this.options.canSend() || this.options.build === undefined) return Promise.resolve()
    const build = this.options.build
    if (this.pending === undefined) {
      let resolvePending!: () => void
      const promise = new Promise<void>((resolve) => { resolvePending = resolve })
      this.pending = { promise, resolve: resolvePending }
    }
    this.clearTimer()
    this.timer = setTimeout(() => {
      this.timer = undefined
      const currentPending = this.pending
      this.pending = undefined
      this.chain = this.chain.then(async () => {
        if (!this.options.canSend()) return
        const next = await build()
        if (!this.options.canSend() || next === this.lastSent) return
        this.lastSent = next
        this.options.sendUpdate(next)
      }).catch((error: unknown) => {
        console.warn('[avenlo-voice] instruction refresh skipped:', briefErrorMessage(error))
      }).finally(() => { currentPending?.resolve() })
    }, INSTRUCTION_REFRESH_DEBOUNCE_MS)
    this.timer.unref()
    return this.pending.promise
  }

  /** 清除尚未触发的防抖定时器并立即释放等待中的刷新 Promise。 */
  clear(): void {
    this.clearTimer()
    const current = this.pending
    if (current !== undefined) { this.pending = undefined; current.resolve() }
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
      new Promise<void>((resolve) => { timer = setTimeout(() => { timer = undefined; resolve() }, timeoutMs) }),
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
  for (const receipt of snapshot.receipts) listener({ type: 'task-receipt', receipt })
}

/**
 * 协调搭子显式静默态与事件通知间的去重、回落与状态变化通知。
 */
export class CompanionSilenceTracker {
  private lastSilent: boolean | undefined
  private eventMuted: boolean | undefined

  constructor(private readonly hostCtx: Context | undefined, private readonly sessionId: string) {}

  private hasCompanionService(): boolean {
    return typeof this.hostCtx?.get === 'function' && this.hostCtx.get('avenloCompanion') !== undefined
  }

  /**
   * 响应 `avenlo/silent-changed` 事件并立即触发静默状态同步。
   * @param silent - 事件宣告的最新静默状态。
   * @param hasActivePlaybackOrDrain - 判断当前是否仍在播报或排空的回调。
   * @param onBecameSilent - 由非静默转入静默或需切断播报时调用的回调。
   * @param onChanged - 静默布尔值发生变化时调用的 UI 通知回调。
   */
  applySilentEvent(
    silent: boolean,
    hasActivePlaybackOrDrain: () => boolean,
    onBecameSilent: () => void,
    onChanged: (next: boolean) => void,
  ): void {
    this.eventMuted = !this.hasCompanionService() || isCompanionMuted(this.hostCtx, this.sessionId) !== silent ? silent : undefined
    this.sync(hasActivePlaybackOrDrain, onBecameSilent, onChanged)
  }

  /**
   * 同步当前有效静默态并在新进入静默或仍有残留播报时执行切断回调。
   * @param hasActivePlaybackOrDrain - 判断当前是否仍在播报或排空的回调。
   * @param onBecameSilent - 进入静默时中断播报的回调。
   * @param onChanged - 静默状态变化时向外发送事件的回调。
   * @returns 当前最终生效的静默状态。
   */
  sync(hasActivePlaybackOrDrain: () => boolean, onBecameSilent: () => void, onChanged: (next: boolean) => void): boolean {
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
    if (this.eventMuted === undefined) return fromCompanion
    if (this.hasCompanionService() && fromCompanion === this.eventMuted) {
      this.eventMuted = undefined
      return fromCompanion
    }
    return this.eventMuted
  }
}
