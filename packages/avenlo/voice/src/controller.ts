import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type WebSocket from 'ws'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-plugin-state'
import type {} from '@deepseek-ai/dsh-workspace'
import type { PluginStateApi } from '@deepseek-ai/dsh-plugin-state'
import type { Duplex } from 'node:stream'
import type { LlmCallConfig, ReasoningEffortId } from '@deepseek-ai/dsh-llm'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'avenlo-voice': {
      kind: 'avenlo-voice'
    }
    /** Read-only legacy voice handoff marker kept for pre-rename session logs. */
    'dsh-livevoice': {
      kind: 'dsh-livevoice'
    }
    /** Final ASR text attributed to the owner; distinct from internal voice handoffs. */
    'user-voice': {
      kind: 'user'
      form: 'voice-final'
      callToken: string
      transcriptId: string
    }
  }
}

import type { SessionId, Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { AliyunVoiceProvider } from './aliyun/client.js'
import { presentFinalTranscript, presentRecognizedTranscript } from './conversation.js'
import { LiveDelegations } from './live-delegations.js'
import {
  precipitateVoiceCallOnHangup,
  type VoiceHangupPrecipitationPayload,
} from './hangup-precipitation.js'
import { briefLiveDelegation, renderWorkerHandoff, type TranscriptLine } from './handoff.js'
import { PLUGIN_ID } from './ids.js'
import type { LiveConnectionCode } from './kinds.js'
import { livePhaseForSpeech, liveWorkRoute } from './work.js'
import { type LiveUiEvent } from './events.js'
import { LiveVoiceError } from './failure.js'
import {
  buildDelegationContextAppend,
  chunkLiveContext,
  type LiveClientMessage,
  type LiveContextChannel,
  type LivePhase,
  type LiveServerEvent,
  type LiveUsageMetric,
  type LiveUsageSource,
} from './protocol.js'
import {
  emptyTranscriptState,
  ingestLiveEvent,
  type LiveTranscript,
  type TranscriptState,
} from './transcript.js'
import type { VoiceProvider, VoiceProviderSession, VoiceTransport } from './provider/types.js'
import { renderLiveInstructions } from './prompts.js'
import { hasToolCalls, textFromBlocks } from './text.js'
import { resolveLiveVoice } from './voices.js'
import { LiveTaskReceiptLog, type LiveTaskReceipt } from './receipts.js'
import {
  addToBoundedSet,
  admitAndEnqueueVoiceMessage,
  attachAudioSocketBridge,
  attachConsentedWatchFramesAsync,
  buildVoiceDomainState,
  buildVoiceUserMessage,
  classifyVoiceUtterance,
  CompanionSilenceTracker,
  createPendingProviderEvents,
  drainWithTimeout,
  formatReceiptStatusMessage,
  hasMicSpeechEnergy,
  hasVisualDeixis,
  InstructionRefreshCoordinator,
  isCommentaryReceiptStatus,
  joinVoiceSegments,
  openVoiceDomain,
  PTT_COMMIT_FRAME_PREFIX,
  readOpenTurnNumber,
  readSafePulseTag,
  recentTranscript,
  replayLiveUiSnapshot,
  SEND_CHAIN_CLOSE_TIMEOUT_MS,
  setInBoundedMap,
  taskReceiptOutcome,
  VoiceInputBuffer,
  VoiceTraceTracker,
  type AudioSocket,
  type PendingVoiceInput,
  type VoiceDomainBinding,
  type VoiceTurnTrace,
} from './controller-helpers.js'
import { SpokenPlaybackCoordinator } from './controller-spoken.js'

export type { LiveTranscript }
export type { LiveUiEvent }
export type { VoiceProviderKind, VoiceTransport } from './provider/types.js'
export { hasVisualDeixis } from './controller-helpers.js'

/** 单路活跃实时语音通话控制句柄。 */
export interface LiveCallHandle {
  readonly callToken: string
  readonly callId: string
  readonly answer?: string
  readonly voice: string
  readonly sessionId: string
  readonly transport?: VoiceTransport
  subscribe(listener: (event: LiveUiEvent) => void): () => void
  /**
   * 挂载非 WebRTC 提供方的 PCM16 音频通道：入站二进制帧为 16 kHz 麦克风音频，
   * 出站二进制帧为提供方返回的 24 kHz 语音。可传 `ws` WebSocket 或 Node 双工流。
   */
  attachAudio?(socket: Duplex | WebSocket): void | Promise<void>
  /** 客户端回报指定响应音频已全部播放排空。 */
  notifyPlaybackDrained?(responseId: string): void
  /** 按住说话（PTT）开麦/松手立即提交控制。 */
  setPushToTalk?(active: boolean): void
  /** Cancel the provider's current spoken response without ending the call. */
  cancelSpeech(): Promise<void>
  close(): Promise<void>
}

/** `LiveCallRegistry` 构造时注入的提供方与会话状态选项。 */
export interface LiveCallProviderOptions {
  readonly aliyun?: VoiceProvider
  readonly env?: NodeJS.ProcessEnv
  /** Resolves the effective Aliyun voice for the call before connecting. */
  readonly resolveVoice?: (requestedVoice?: string) => string | Promise<string>
  /**
   * 可选单次拨号预解析回调，复用单次配置与凭据解析结果并提前判定是否由 Session 独占口播。
   */
  readonly prepareDial?: (input: {
    readonly sessionId: string
    readonly voice?: string
    readonly signal: AbortSignal
  }) => Promise<{
    readonly voice: string
    readonly sessionOwned?: boolean
    readonly provider?: VoiceProvider
  }>
  /** Builds the voice-model instructions for one session (persona/mood etc.). */
  readonly instructions?: (sessionId: string) => string | Promise<string>
  /** Host context for the call's disposable session-scoped `avenlo-voice` plugin state domain. */
  readonly ctx?: Context
  /** Optional `pluginState` service or accessor for callers without a full Cordis `Context`. */
  readonly pluginState?: PluginStateApi | (() => PluginStateApi | undefined)
  /** Quiet interval after recognition before a complete utterance is admitted. */
  readonly turnSettleMs?: number
  /** Safety timer while a continuation awaits another final transcript. */
  readonly turnContinuationMs?: number
  /** Optional non-blocking observer invoked asynchronously after hangup when meaningful speech was recorded. */
  readonly onCallTranscriptSettled?: (payload: VoiceHangupPrecipitationPayload) => void | Promise<void>
}

const VERIFIED_ASR_MAX_SESSIONS = 64
const VERIFIED_ASR_MAX_PER_SESSION = 128
const VERIFIED_ASR_TTL_MS = 24 * 60 * 60_000
const LOW_VOICE_REASONING_EFFORTS = ['low', 'minimal', 'off', 'none'] as const

interface DowngradedReasoningBaseline {
  readonly provider: string
  readonly model: string
  readonly explicitEffort: ReasoningEffortId | undefined
  readonly effectiveEffort: ReasoningEffortId | undefined
  readonly loweredEffort: ReasoningEffortId
  headerRewritten: boolean
}

interface PendingReasoningRestore {
  readonly baseline: DowngradedReasoningBaseline
  readonly dispose: () => void
}

const pendingReasoningRestores = new WeakMap<Agent, PendingReasoningRestore>()

function readRequestHeader(agent: Agent): ReturnType<Session['requestHeader']> {
  return typeof agent.session.requestHeader === 'function' ? agent.session.requestHeader() : undefined
}

function installPendingReasoningRestore(agent: Agent, baseline: DowngradedReasoningBaseline): void {
  pendingReasoningRestores.get(agent)?.dispose()
  if (typeof agent.session.append === 'function') {
    try {
      agent.session.append('model/selection', {
        provider: baseline.provider,
        model: baseline.model,
        ...(baseline.effectiveEffort === undefined ? {} : { reasoningEffort: String(baseline.effectiveEffort) }),
      })
    } catch {
      // Session may already be disposed during teardown.
    }
  }
  let disposed = false
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    if (pendingReasoningRestores.get(agent) === entry) {
      pendingReasoningRestores.delete(agent)
    }
    offRequest()
    offSessionEvent()
    offDisposed()
  }
  const offRequest = agent.ctx.on('agent/request', async ({ agent: reqAgent }, next): Promise<LlmCallConfig> => {
    const config = await next()
    if (disposed || reqAgent !== agent) return config
    if (config.provider !== baseline.provider || config.model !== baseline.model) {
      dispose()
      return config
    }
    if (config.reasoningEffort !== baseline.loweredEffort) {
      return config
    }
    if (baseline.explicitEffort !== undefined) {
      return { ...config, reasoningEffort: baseline.explicitEffort }
    }
    const { reasoningEffort: _lowered, ...withoutLoweredEffort } = config
    return withoutLoweredEffort
  }, { prepend: true })
  const offSessionEvent = agent.ctx.on('session/event', (session: Session, event: SessionEvent) => {
    if (disposed || session.id !== agent.session.id) return
    if (event.type === 'model/selection') {
      dispose()
      return
    }
    if (event.type === 'request/header') {
      const { provider, model, reasoningEffort } = event.data.header.config
      if (provider !== baseline.provider || model !== baseline.model || reasoningEffort !== baseline.loweredEffort) {
        dispose()
      }
    }
  })
  const offDisposed = agent.ctx.on('agent/disposed', ({ agent: disposedAgent }) => {
    if (disposedAgent === agent) dispose()
  })
  const entry: PendingReasoningRestore = { baseline, dispose }
  pendingReasoningRestores.set(agent, entry)
}

/** 串行托管本进程活跃实时语音通话、会话级 `pluginState` 域与委托核验状态。 */
export class LiveCallRegistry {
  private readonly calls = new Map<string, LiveCallSession>()
  private readonly confirmedStops = new Set<string>()
  private readonly verifiedAsrBySession = new Map<string, Map<string, { readonly text: string; readonly at: number }>>()
  private operationTail: Promise<void> = Promise.resolve()
  private readonly aliyunProvider: VoiceProvider
  private readonly resolveVoiceOption: ((requestedVoice?: string) => string | Promise<string>) | undefined
  private readonly prepareDial: LiveCallProviderOptions['prepareDial']
  private readonly instructions: ((sessionId: string) => string | Promise<string>) | undefined
  private readonly hostCtx: Context | undefined
  private readonly pluginState: PluginStateApi | (() => PluginStateApi | undefined) | undefined
  private readonly turnSettleMs: number
  private readonly turnContinuationMs: number
  private readonly onCallTranscriptSettled: ((payload: VoiceHangupPrecipitationPayload) => void | Promise<void>) | undefined

  constructor(
    private readonly resolveAgent: (sessionId: string) => Agent | undefined,
    providers: LiveCallProviderOptions = {},
  ) {
    this.aliyunProvider = providers.aliyun ?? new AliyunVoiceProvider(providers.env ?? process.env)
    this.resolveVoiceOption = providers.resolveVoice
    this.prepareDial = providers.prepareDial
    this.instructions = providers.instructions
    this.hostCtx = providers.ctx
    this.pluginState = providers.pluginState
    this.turnSettleMs = providers.turnSettleMs ?? 0
    this.turnContinuationMs = Math.max(this.turnSettleMs, providers.turnContinuationMs ?? 3_000)
    this.onCallTranscriptSettled = providers.onCallTranscriptSettled
  }

  /**
   * 独占开启绑定指定根会话的实时语音通话（自动关闭先前活跃通话）。
   * @param input - 目标会话 ID、可选音色、恢复判断与拨号取消信号。
   * @returns 已连接就绪的通话句柄。
   */
  start(input: {
    sessionId: string
    voice?: string
    canResume?: () => boolean
    signal?: AbortSignal
  }): Promise<LiveCallHandle> {
    return this.enqueue(() => this.startExclusive(input))
  }

  private async startExclusive(input: {
    sessionId: string
    voice?: string
    canResume?: () => boolean
    signal?: AbortSignal
  }): Promise<LiveCallHandle> {
    input.signal?.throwIfAborted()
    const sessionId = brandString<SessionId>(input.sessionId)
    this.requireUnarchivedSession(sessionId)
    let agent = this.resolveAgent(input.sessionId)
    if (agent === undefined && input.canResume?.() === true) {
      agent = await this.resumeRootAgent(sessionId)
    }
    input.signal?.throwIfAborted()
    if (agent === undefined) {
      throw new LiveVoiceError('session-unavailable', 409, 'The selected Session is unavailable for live voice.')
    }
    await this.closeCurrentCalls()
    input.signal?.throwIfAborted()
    const abort = new AbortController()
    const onCallerAbort = (): void => {
      abort.abort(input.signal?.reason instanceof Error ? input.signal.reason : new Error('Live call request aborted'))
    }
    input.signal?.addEventListener('abort', onCallerAbort, { once: true })
    try {
      const prepared = this.prepareDial === undefined
        ? undefined
        : await this.prepareDial({ sessionId: input.sessionId, voice: input.voice, signal: abort.signal })
      input.signal?.throwIfAborted()
      const voice = prepared !== undefined
        ? prepared.voice
        : this.resolveVoiceOption === undefined
          ? resolveLiveVoice(input.voice)
          : await this.resolveVoiceOption(input.voice)
      input.signal?.throwIfAborted()
      const provider = prepared?.provider ?? this.aliyunProvider
      const sessionOwned = prepared?.sessionOwned ?? provider.sessionOwned === true
      const realtimeSessionId = randomUUID()
      const eventBridge = createPendingProviderEvents()
      const instructionsProvider = this.instructions
      const buildInstructions = instructionsProvider === undefined
        ? () => renderLiveInstructions()
        : () => instructionsProvider(input.sessionId)
      const instructions = sessionOwned ? '' : await buildInstructions()
      input.signal?.throwIfAborted()
      this.requireUnarchivedSession(sessionId)
      const providerSession = await provider.start({
        sessionId: input.sessionId,
        realtimeSessionId,
        voice,
        instructions,
        signal: abort.signal,
      }, eventBridge.events)
      let voiceDomain: VoiceDomainBinding | undefined
      try {
        input.signal?.throwIfAborted()
        voiceDomain = await openVoiceDomain({
          hostCtx: this.hostCtx,
          pluginState: this.pluginState,
          sessionId: input.sessionId,
        })
      } catch (error) {
        await providerSession.close().catch(() => { console.warn('[avenlo-voice] superseded provider close remains unconfirmed') })
        throw error
      }
      const callToken = randomUUID()
      const session = new LiveCallSession({
        callToken,
        callId: providerSession.callId,
        answer: providerSession.answer,
        transport: providerSession.transport,
        voice,
        sessionId: input.sessionId,
        agent,
        provider: providerSession,
        abort,
        voiceDomain,
        hostCtx: this.hostCtx,
        buildInstructions,
        initialInstructions: instructions,
        turnSettleMs: this.turnSettleMs,
        turnContinuationMs: this.turnContinuationMs,
        onVerifiedAsr: (sid, messageId, rawAsrText) => {
          this.recordVerifiedAsr(sid, messageId, rawAsrText)
        },
        onDiscardVerifiedAsr: (sid, messageId) => {
          this.deleteVerifiedAsrMessage(sid, messageId)
        },
        onCallTranscriptSettled: this.onCallTranscriptSettled,
      })
      eventBridge.attach(session)
      this.calls.set(callToken, session)
      try {
        session.throwIfTerminated()
        input.signal?.throwIfAborted()
        await session.connect()
        session.throwIfTerminated()
      } catch (error) {
        try {
          await session.waitForTerminalClose()
          await this.closeTracked(callToken, session)
        }
        catch (closeError) { throw new AggregateError([error, closeError], 'live call setup and cleanup failed') }
        throw error
      }
      return this.toHandle(session)
    } finally {
      input.signal?.removeEventListener('abort', onCallerAbort)
    }
  }

  private toHandle(session: LiveCallSession): LiveCallHandle {
    return {
      callToken: session.callToken,
      callId: session.callId,
      answer: session.answer,
      voice: session.voice,
      sessionId: session.sessionId,
      transport: session.transport,
      subscribe: listener => session.subscribe(listener),
      attachAudio: (socket) => { session.attachAudio(socket) },
      notifyPlaybackDrained: (responseId) => { session.handlePlaybackDrained(responseId) },
      setPushToTalk: (active) => { session.setPushToTalk(active) },
      cancelSpeech: () => session.cancelSpeech(),
      close: () => this.closeTracked(session.callToken, session),
    }
  }

  private requireUnarchivedSession(sessionId: SessionId): void {
    if (this.hostCtx?.get('workspaceRegistry')?.archivedSessionIds.includes(sessionId)) {
      throw new LiveVoiceError('session-unavailable', 409, 'The selected Session is unavailable for live voice.')
    }
  }

  private async resumeRootAgent(sessionId: SessionId): Promise<Agent | undefined> {
    const controller = this.hostCtx?.get('sessionController')
    if (controller === undefined) return
    const result = await controller.resolveAgent(sessionId)
    if ('error' in result || result.agent.session.id !== sessionId) return
    return this.hostCtx?.get('agents')?.roots().find(agent => agent === result.agent)
  }

  /**
   * 按 `callToken` 查询当前活跃通话句柄。
   * @param callToken - 通话令牌。
   * @returns 匹配的活跃通话句柄；不存在或已关闭时返回 `undefined`。
   */
  get(callToken: string): LiveCallHandle | undefined {
    const session = this.calls.get(callToken)
    return session === undefined ? undefined : this.toHandle(session)
  }

  /** @param callToken 通话身份。 @returns 本进程是否保留该通话已完成关闭的证明。 */
  isStopConfirmed(callToken: string): boolean { return this.confirmedStops.has(callToken) }

  /**
   * 查找并关闭归属指定根会话且尚未关闭的活跃通话，保持 `confirmedStops` 与会话关闭状态一致。
   * @param sessionId - 根会话标识。
   */
  async closeSession(sessionId: string): Promise<void> {
    if (!sessionId) return
    const matching = [...this.calls.entries()].filter(([, session]) => session.sessionId === sessionId)
    await Promise.all(matching.map(([token, session]) => this.closeTracked(token, session)))
  }

  private async closeTracked(callToken: string, session: LiveCallSession): Promise<void> {
    await session.close()
    if (this.calls.get(callToken) !== session) return
    this.calls.delete(callToken)
    addToBoundedSet(this.confirmedStops, callToken, 128)
  }

  /**
   * 关闭当前托管的全部活跃实时语音通话。
   * @returns 全部通话完成关闭与资源释放。
   */
  async closeAll(): Promise<void> {
    await this.enqueue(() => this.closeCurrentCalls())
  }

  /**
   * 遍历所有活跃非 `sessionOwned` 通话，在连接已就绪时防抖合并发送最新 `instructions` 的 `session.update`。
   * @returns 全部活跃通话指令刷新任务排入或跳过后完成。
   */
  async refreshMemoryInstructions(): Promise<void> {
    const sessions = [...this.calls.values()]
    await Promise.all(sessions.map(session => session.refreshInstructions()))
  }

  /**
   * 向所有活跃通话推送显式静默状态变化，在静默开启时立即中止排空期音频并下发 `clear-audio`。
   * @param silent - 搭子最新显式静默状态。
   */
  handleSilentChanged(silent: boolean): void {
    for (const session of this.calls.values()) {
      session.handleSilentChanged(silent)
    }
  }

  /**
   * 查询当前是否存在活跃实时通话。
   * @param sessionId - 可选根会话标识；省略时检查任意会话。
   * @returns 存在匹配活跃通话时返回 `true`。
   */
  hasActiveCall(sessionId?: string): boolean {
    if (sessionId === undefined) return this.calls.size > 0
    for (const call of this.calls.values()) {
      if (call.sessionId === sessionId) return true
    }
    return false
  }

  /**
   * 查询当前活跃实时通话数量。
   * @returns 活跃通话总数。
   */
  activeCallCount(): number {
    return this.calls.size
  }

  private recordVerifiedAsr(sessionId: string, messageId: string, rawAsrText: string, now = Date.now()): void {
    const trimmed = rawAsrText.trim()
    if (!sessionId || !messageId || !trimmed) return
    let sessionMap = this.verifiedAsrBySession.get(sessionId)
    if (sessionMap === undefined) {
      sessionMap = new Map()
    } else {
      this.verifiedAsrBySession.delete(sessionId)
      for (const [id, entry] of sessionMap) {
        if (now - entry.at > VERIFIED_ASR_TTL_MS) sessionMap.delete(id)
      }
    }
    this.verifiedAsrBySession.set(sessionId, sessionMap)
    while (this.verifiedAsrBySession.size > VERIFIED_ASR_MAX_SESSIONS) {
      const oldestSession = this.verifiedAsrBySession.keys().next().value
      if (oldestSession === undefined) break
      this.verifiedAsrBySession.delete(oldestSession)
    }
    sessionMap.delete(messageId)
    sessionMap.set(messageId, { text: trimmed, at: now })
    while (sessionMap.size > VERIFIED_ASR_MAX_PER_SESSION) {
      const oldestMessage = sessionMap.keys().next().value
      if (oldestMessage === undefined) break
      sessionMap.delete(oldestMessage)
    }
  }

  private deleteVerifiedAsrMessage(sessionId: string, messageId: string): void {
    if (!sessionId || !messageId) return
    const sessionMap = this.verifiedAsrBySession.get(sessionId)
    if (sessionMap === undefined) return
    sessionMap.delete(messageId)
    if (sessionMap.size === 0) {
      this.verifiedAsrBySession.delete(sessionId)
    }
  }

  /**
   * 清理指定根会话在内存中保留的已核验 ASR 原文映射（供 `session/disposed` 调用）。
   * @param sessionId - 已销毁的根会话标识。
   */
  clearVerifiedAsrForSession(sessionId: string): void {
    if (!sessionId) return
    this.verifiedAsrBySession.delete(sessionId)
  }

  /**
   * 清空进程内所有会话保留的已核验 ASR 原文映射（供插件卸载清理调用）。
   */
  clearAllVerifiedAsr(): void {
    this.verifiedAsrBySession.clear()
  }

  /**
   * 核验指定根会话与委托消息 ID 是否绑定了同轮真实未改写的阿里云 ASR `final` 定稿原文（通话挂断后按有界容量与 24h TTL 保留至会话销毁或插件卸载）。
   * @param sessionId - 根会话标识。
   * @param messageId - 待核验的委托消息标识。
   * @returns 核实通过时返回非空真 ASR 原文；未命中或已过期/已清理时返回 `undefined`。
   */
  verifiedAsrTextForMessage(sessionId: string, messageId: string): string | undefined {
    if (!sessionId || !messageId) return undefined
    const sessionMap = this.verifiedAsrBySession.get(sessionId)
    if (sessionMap !== undefined) {
      const entry = sessionMap.get(messageId)
      if (entry !== undefined) {
        if (Date.now() - entry.at <= VERIFIED_ASR_TTL_MS && entry.text.trim().length > 0) {
          return entry.text
        }
        sessionMap.delete(messageId)
        if (sessionMap.size === 0) this.verifiedAsrBySession.delete(sessionId)
      }
    }
    for (const call of this.calls.values()) {
      if (call.sessionId !== sessionId) continue
      const verified = call.verifiedAsrTextForMessage(messageId)
      if (verified !== undefined && verified.trim().length > 0) return verified
    }
    return undefined
  }

  private async closeCurrentCalls(): Promise<void> {
    const sessions = [...this.calls.entries()]
    await Promise.all(sessions.map(([token, session]) => this.closeTracked(token, session)))
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operationTail.then(operation)
    // The public caller still receives the original rejection, while the tail
    // always recovers so one failed dial cannot poison later starts/shutdown.
    this.operationTail = result.then(() => undefined, () => undefined)
    return result
  }
}

class LiveCallSession {
  readonly callToken: string
  readonly callId: string
  readonly answer: string | undefined
  readonly transport: VoiceTransport
  readonly voice: string
  readonly sessionId: string

  private readonly agent: Agent
  private readonly provider: VoiceProviderSession
  private readonly abort: AbortController
  private readonly voiceDomain: VoiceDomainBinding | undefined
  private readonly hostCtx: Context | undefined
  private readonly listeners = new Set<(event: LiveUiEvent) => void>()
  private readonly offAgent: () => void
  private readonly sendQueue: LiveClientMessage[] = []
  private sendQueueHead = 0
  private sendDrainPromise: Promise<void> | undefined
  private readonly instructionRefresher: InstructionRefreshCoordinator
  private lastDomainJson: string | undefined
  private readonly audioQueue: Buffer[] = []
  private audioQueueHead = 0
  private audioDrainPromise: Promise<void> | undefined
  private audioSocket: AudioSocket | undefined
  private detachAudioSocket: (() => void) | undefined
  private closed = false
  private closing = false
  private closeAttempt: Promise<void> | undefined
  private terminalError: Error | undefined
  private terminalClose: Promise<void> | undefined
  private ready = false
  private phase: LivePhase = 'connecting'
  private readonly delegations = new LiveDelegations()
  private transcripts: TranscriptState = emptyTranscriptState()
  private lastTranscript: LiveTranscript | undefined
  private lastReplyTextOnly = false
  private lastUsage: { source: LiveUsageSource; metrics: readonly LiveUsageMetric[] } | undefined
  private spoken: TranscriptLine[] = []
  private precipitatedOnClose = false
  private readonly receiptLog = new LiveTaskReceiptLog()
  private readonly seenDelegationIds = new Set<string>()
  private readonly dispatchedAsrIds = new Set<string>()
  private readonly fallbackVoiceItems = new Set<string>()
  private readonly fallbackDelegationMessageBySegment = new Map<string, string>()
  private readonly verifiedAsrByMessageId = new Map<string, string>()
  private readonly delegationPlaybackGenerations = new Map<string, number>()
  private readonly sessionTurnsWithTools = new Set<number>()
  private readonly spokenLogicalResults = new Set<string>()
  private readonly traces: VoiceTraceTracker
  private readonly inputBuffer: VoiceInputBuffer
  private readonly turnSettleMs: number
  private readonly turnContinuationMs: number
  private readonly t0 = Date.now()
  private markedFirstFrame = false
  private ownedUserTurn = 0
  private ownedAssistantTurn = 0
  private readonly recognized = new Set<string>()
  private readonly sessionRequests = new Map<string, {
    generation: number
    turn?: number
    question: string
    text: string
    seq: number
    trace?: VoiceTurnTrace
  }>()
  private readonly claimedInputs = new Map<number, Set<string>>()
  private readonly preexistingTurn: number | undefined
  private readonly silence: CompanionSilenceTracker
  private readonly playback: SpokenPlaybackCoordinator
  private readonly onVerifiedAsr: ((sessionId: string, messageId: string, rawAsrText: string) => void) | undefined
  private readonly onDiscardVerifiedAsr: ((sessionId: string, messageId: string) => void) | undefined
  private readonly onCallTranscriptSettled: ((payload: VoiceHangupPrecipitationPayload) => void | Promise<void>) | undefined
  private downgradedReasoningBaseline: DowngradedReasoningBaseline | undefined
  private userChangedModelSelectionDuringCall = false

  constructor(options: {
    callToken: string
    callId: string
    answer?: string
    transport: VoiceTransport
    voice: string
    sessionId: string
    agent: Agent
    provider: VoiceProviderSession
    abort: AbortController
    voiceDomain?: VoiceDomainBinding
    hostCtx?: Context
    buildInstructions?: () => string | Promise<string>
    initialInstructions?: string
    turnSettleMs: number
    turnContinuationMs: number
    onVerifiedAsr?: (sessionId: string, messageId: string, rawAsrText: string) => void
    onDiscardVerifiedAsr?: (sessionId: string, messageId: string) => void
    onCallTranscriptSettled?: (payload: VoiceHangupPrecipitationPayload) => void | Promise<void>
  }) {
    this.callToken = options.callToken
    this.callId = options.callId
    this.answer = options.answer
    this.transport = options.transport
    this.voice = options.voice
    this.sessionId = options.sessionId
    this.agent = options.agent
    this.provider = options.provider
    this.abort = options.abort
    this.voiceDomain = options.voiceDomain
    this.hostCtx = options.hostCtx
    this.turnSettleMs = options.turnSettleMs
    this.turnContinuationMs = options.turnContinuationMs
    this.onVerifiedAsr = options.onVerifiedAsr
    this.onDiscardVerifiedAsr = options.onDiscardVerifiedAsr
    this.onCallTranscriptSettled = options.onCallTranscriptSettled
    this.silence = new CompanionSilenceTracker(this.hostCtx, this.sessionId)
    this.instructionRefresher = new InstructionRefreshCoordinator({
      initialInstructions: options.initialInstructions,
      canSend: () => !this.closed && !this.closing && !this.provider.sessionOwned && this.ready,
      build: options.buildInstructions,
      sendUpdate: (instructions) => { this.queueSend({ type: 'session.update', session: { instructions } }) },
    })
    this.traces = new VoiceTraceTracker({
      callId: this.callId,
      t0: this.t0,
      mode: () => (this.provider.sessionOwned ? 'session' : 'omni'),
    })
    this.inputBuffer = new VoiceInputBuffer({
      t0: this.t0,
      turnContinuationMs: this.turnContinuationMs,
      isTerminated: () => this.closed || this.closing,
      getSpeechStoppedAt: () => this.traces.activeUtterance?.trace.speechStoppedAt,
      onCommit: (pending) => { this.commitPendingVoiceInput(pending) },
    })
    this.playback = new SpokenPlaybackCoordinator({
      callId: this.callId,
      t0: this.t0,
      provider: this.provider,
      agent: this.agent,
      isTerminated: () => this.closed || this.closing,
      syncSilentState: () => this.syncSilentState(),
      hasActiveWork: () => this.delegations.active || this.sessionRequests.size > 0,
      hasActiveDelegations: () => this.delegations.active,
      getPhase: () => this.phase,
      emitPhase: (phase) => { this.emitPhase(phase) },
      emitReplyTextOnly: () => {
        this.lastReplyTextOnly = true
        this.emit({ type: 'reply-text-only' })
      },
      getAudioSocket: () => this.audioSocket,
      detachAudio: () => { this.detachAudio() },
      fail: (message) => { this.fail(message) },
      canStreamOwnedTurn: turn => this.canStreamOwnedTurn(turn),
      markSessionTurnWithTools: (turn) => { this.sessionTurnsWithTools.add(turn) },
      hasSessionTurnWithTools: turn => this.sessionTurnsWithTools.has(turn),
      markToolsDone: (trace) => { this.traces.markToolsDone(trace) },
      settleOwnedIdlePhase: () => { this.settleOwnedIdlePhase() },
    })
    this.syncSilentState()
    this.syncVoiceDomain()
    if (this.provider.sessionOwned) {
      const inherited = pendingReasoningRestores.get(this.agent)
      if (inherited !== undefined) {
        inherited.dispose()
        const header = readRequestHeader(this.agent)
        if (
          header !== undefined
          && header.config.provider === inherited.baseline.provider
          && header.config.model === inherited.baseline.model
          && header.config.reasoningEffort === inherited.baseline.loweredEffort
        ) {
          this.downgradedReasoningBaseline = { ...inherited.baseline, headerRewritten: true }
        }
      }
    }
    this.preexistingTurn = this.provider.sessionOwned ? readOpenTurnNumber(this.hostCtx, this.agent) : undefined
    const offs = [
      this.agent.ctx.on('session/event', (session: Session, event: SessionEvent) => {
        if (session.id !== this.agent.session.id) return
        this.handleSessionEvent(event)
      }),
      this.agent.ctx.on('agent/assistant-stream', ({ agent, frame }) => {
        if (agent !== this.agent) return
        this.playback.handleAssistantStream(frame)
      }),
      this.agent.ctx.on('agent/inbox/inserted', ({ agent }) => {
        if (agent === this.agent) this.playback.abortOralSelection()
      }),
      this.agent.ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
        if (agent !== this.agent || this.closed || this.closing) return
        const messageId = String(message.id)
        if (this.provider.sessionOwned) {
          const claimed = this.claimedInputs.get(turn) ?? new Set<string>()
          claimed.add(messageId)
          this.claimedInputs.set(turn, claimed)
        }
        const request = this.sessionRequests.get(messageId)
        if (request && request.turn === undefined) request.turn = turn
        const trace = request?.trace ?? this.traces.byMessageId.get(messageId)
        if (trace !== undefined) {
          this.traces.bySessionTurn.set(turn, trace)
          if (trace.claimedAt === undefined) {
            const now = Date.now()
            trace.claimedAt = now
            this.traces.logTrace(trace, 'session_claimed', now)
          }
        }
        this.delegations.claim(message.id, turn)
        this.emitReceipt(this.receiptLog.claimed(messageId, turn))
      }),
      this.agent.ctx.on('agent/inbox/discarded', ({ agent, message }) => {
        if (agent !== this.agent || this.closed || this.closing) return
        const messageId = String(message.id)
        this.sessionRequests.delete(messageId)
        this.traces.byMessageId.delete(messageId)
        this.verifiedAsrByMessageId.delete(messageId)
        this.onDiscardVerifiedAsr?.(this.sessionId, messageId)
        this.delegations.discard(message.id)
        this.emitReceipt(this.receiptLog.discarded(messageId))
        if (!this.delegations.active && this.sessionRequests.size === 0 && this.phase === 'working') {
          this.emitPhase('listening')
        }
      }),
      ...(this.provider.sessionOwned
        ? [
          this.agent.ctx.on('agent/request', async ({ agent, signal }, next): Promise<LlmCallConfig> => {
            const config = await next()
            if (
              this.closed
              || this.closing
              || agent !== this.agent
              || agent.session.id !== this.sessionId
              || !config.provider
              || !config.model
            ) {
              return config
            }
            const llm = (typeof this.hostCtx?.get === 'function' ? this.hostCtx.get('llm') : undefined)
              ?? (typeof this.agent.ctx.get === 'function' ? this.agent.ctx.get('llm') : undefined)
            if (llm === undefined || typeof llm.resolveModelInfo !== 'function') {
              return config
            }
            try {
              const isCallClosed = (): boolean => this.closed || this.closing
              const modelInfo = await llm.resolveModelInfo(config.provider, config.model, signal)
              if (isCallClosed()) return config
              signal.throwIfAborted()
              const efforts = modelInfo.reasoning?.efforts
              if (efforts === undefined || efforts.length === 0) return config
              const currentEffort = config.reasoningEffort ?? modelInfo.reasoning?.defaultEffort
              if (
                currentEffort !== undefined
                && LOW_VOICE_REASONING_EFFORTS.some(effort => effort === String(currentEffort))
              ) {
                return config
              }
              const ids = efforts
                .map(item => item.id)
                .filter((id): id is ReasoningEffortId => typeof id === 'string' && id.length > 0)
              for (const preferred of LOW_VOICE_REASONING_EFFORTS) {
                const match = ids.find(id => String(id) === preferred)
                if (match !== undefined) {
                  if (!this.userChangedModelSelectionDuringCall && this.downgradedReasoningBaseline === undefined) {
                    const priorHeader = readRequestHeader(this.agent)
                    const priorMatchesRoute = priorHeader !== undefined
                      && priorHeader.config.provider === config.provider
                      && priorHeader.config.model === config.model
                    const explicitEffort = config.reasoningEffort !== undefined
                      ? config.reasoningEffort
                      : priorMatchesRoute && priorHeader.adapterDefaults?.reasoningEffort !== true
                        ? priorHeader.config.reasoningEffort
                        : undefined
                    const effectiveEffort = explicitEffort
                      ?? (priorMatchesRoute ? priorHeader.config.reasoningEffort : undefined)
                      ?? modelInfo.reasoning?.defaultEffort
                    this.downgradedReasoningBaseline = {
                      provider: config.provider,
                      model: config.model,
                      explicitEffort,
                      effectiveEffort,
                      loweredEffort: match,
                      headerRewritten: false,
                    }
                  }
                  return { ...config, reasoningEffort: match }
                }
              }
              return config
            } catch (error) {
              signal.throwIfAborted()
              void error
              return config
            }
          }, { prepend: true }),
        ]
        : []),
    ]
    this.offAgent = () => {
      for (const off of offs) off()
    }
  }

  async connect(): Promise<void> {
    await this.provider.connect()
    // session.started rides the provider transport after this connect. Waiting
    // for it here deadlocks signaling against ICE.
    this.traces.mark('sideband')
  }

  refreshInstructions(): Promise<void> {
    return this.instructionRefresher.refresh()
  }

  verifiedAsrTextForMessage(messageId: string): string | undefined {
    if (this.closed || this.closing || messageId.length === 0) return undefined
    return this.verifiedAsrByMessageId.get(messageId)
  }

  private rememberVerifiedAsrMessage(messageId: string, rawAsrText: string): void {
    const trimmed = rawAsrText.trim()
    if (!messageId || !trimmed || this.closed || this.closing) return
    setInBoundedMap(this.verifiedAsrByMessageId, messageId, trimmed, 128)
    this.onVerifiedAsr?.(this.sessionId, messageId, trimmed)
  }

  throwIfTerminated(): void {
    if (this.terminalError !== undefined) throw this.terminalError
  }

  async waitForTerminalClose(): Promise<void> {
    await this.terminalClose
  }

  subscribe(listener: (event: LiveUiEvent) => void): () => void {
    const silent = this.syncSilentState()
    this.listeners.add(listener)
    replayLiveUiSnapshot(listener, {
      ready: this.ready,
      silent,
      phase: this.phase,
      lastTranscript: this.lastTranscript,
      lastReplyTextOnly: this.lastReplyTextOnly,
      lastUsage: this.lastUsage,
      receipts: this.receiptLog.snapshot(),
    })
    return () => { this.listeners.delete(listener) }
  }

  cancelSpeech(): Promise<void> {
    return this.playback.cancelSpeech()
  }

  close(): Promise<void> {
    this.playback.clearSpeechDrainTimer()
    this.instructionRefresher.clear()
    this.inputBuffer.clear()
    this.fallbackVoiceItems.clear()
    this.fallbackDelegationMessageBySegment.clear()
    this.verifiedAsrByMessageId.clear()
    this.delegationPlaybackGenerations.clear()
    if (this.closed) return Promise.resolve()
    if (this.closeAttempt !== undefined) return this.closeAttempt
    if (!this.closing) {
      this.closing = true
      this.scheduleHangupPrecipitation()
      this.playback.close()
      this.sessionTurnsWithTools.clear()
      this.spokenLogicalResults.clear()
      this.traces.clear()
      for (const receipt of this.receiptLog.stopTracking()) this.emitReceipt(receipt)
      this.offAgent()
      this.restoreDowngradedReasoningIfNeeded()
    }
    const attempt = (async () => {
      await drainWithTimeout(this.sendDrainPromise ?? Promise.resolve(), SEND_CHAIN_CLOSE_TIMEOUT_MS)
      this.sendQueue.length = 0
      this.sendQueueHead = 0
      this.audioQueue.length = 0
      this.audioQueueHead = 0
      this.abort.abort()
      const socket = this.audioSocket
      this.detachAudio()
      if (socket && typeof socket.send === 'function' && typeof socket.close === 'function') {
        try { socket.close(1000, 'call closed') } catch { /* socket may already be closed */ }
      }
      await this.provider.close()
      await this.voiceDomain?.clearAndDispose()
      this.closed = true
      this.emit({ type: 'closed' })
      this.listeners.clear()
    })()
    this.closeAttempt = attempt
    void attempt.then(() => { if (this.closeAttempt === attempt) this.closeAttempt = undefined },
      () => { if (this.closeAttempt === attempt) this.closeAttempt = undefined })
    return attempt
  }

  /**
   * 挂载提供方的 PCM16 音频 socket：socket 入站帧按 16 kHz 麦克风音频处理，
   * 提供方音频按 24 kHz PCM16 二进制帧写回。
   * @param socket - 升级后的 WebSocket 或 Node 双工音频流。
   */
  attachAudio(socket: Duplex | WebSocket): void {
    if (this.closed || this.closing) {
      closeIncomingAudioSocket(socket)
      return
    }
    this.detachAudio()
    const bridge = attachAudioSocketBridge({
      socket,
      onDrainedFrame: (drainedId) => { this.handlePlaybackDrained(drainedId) },
      onPcmFrame: (pcm16) => {
        const activeUtterance = this.traces.activeUtterance
        const waitingForNextSegment = this.inputBuffer.pending?.final !== undefined && this.inputBuffer.speechItem !== undefined
        const recentlyStopped = activeUtterance?.dispatched === false && activeUtterance.trace.speechStoppedAt !== undefined
        if (this.provider.sessionOwned && (waitingForNextSegment || recentlyStopped) && hasMicSpeechEnergy(pcm16)) {
          this.inputBuffer.speechActivityAt = Date.now()
        }
        if (!this.markedFirstFrame) {
          this.markedFirstFrame = true
          console.log(`[avenlo-voice] +${Date.now() - this.t0}ms first browser audio frame`)
        }
        this.queueAudio(pcm16)
      },
      onClose: (transport) => {
        if (this.audioSocket === transport) this.detachAudio()
      },
    })
    this.audioSocket = bridge.transport
    this.playback.resetAnnouncedResponses()
    this.detachAudioSocket = () => { bridge.detach() }
  }

  /** Refresh the continuation deadline for a still-open ASR segment. */
  handleSpeechProgress(itemId: string): void {
    if (this.closed || this.closing || !this.provider.sessionOwned || this.inputBuffer.speechItem !== itemId) return
    this.inputBuffer.speechActivityAt = Date.now()
  }

  /** 记录用户停止说话时刻，按提供方事件身份关联最终转写。 */
  handleSpeechStopped(itemId?: string): void {
    if (this.closed || this.closing) return
    const currentItem = this.inputBuffer.speechItem
    const segmentStopped = currentItem !== undefined
      && (itemId === undefined || currentItem === null || currentItem === itemId)
    if (itemId !== undefined && (currentItem === undefined || currentItem === null || currentItem === itemId)) {
      this.inputBuffer.lastSegmentId = itemId
    }
    if (itemId === undefined || currentItem === null || currentItem === itemId) this.inputBuffer.speechItem = undefined
    const now = Date.now()
    let utterance = this.traces.activeUtterance
    if (this.inputBuffer.pending !== undefined && utterance !== undefined) {
      if (this.provider.sessionOwned && segmentStopped && this.inputBuffer.pending.final?.id !== itemId) {
        this.inputBuffer.settle(this.turnContinuationMs)
      }
      if (utterance.trace.speechStoppedAt === undefined) {
        utterance.trace.speechStoppedAt = now
        this.traces.logTrace(utterance.trace, 'speech_stopped', now)
      }
      return
    }
    const sameFinal = !this.provider.sessionOwned && utterance?.hasAsrFinal === true
      && (itemId !== undefined ? itemId === utterance.providerItemId : utterance.trace.speechStoppedAt === undefined)
    if (!sameFinal) {
      if (itemId !== undefined && (this.dispatchedAsrIds.has(itemId) || this.recognized.has(itemId))) return
      if (!this.provider.sessionOwned) {
        this.playback.clearBlockedUnsolicited()
        this.playback.revokeOmniGrant()
      }
      if (utterance === undefined || utterance.dispatched || utterance.hasAsrFinal) {
        utterance = this.traces.createUtterance(now)
      }
    }
    if (utterance !== undefined && utterance.trace.speechStoppedAt === undefined) {
      utterance.trace.speechStoppedAt = now
      this.traces.logTrace(utterance.trace, 'speech_stopped', now)
    }
  }

  /** 把提供方返回的 PCM16 音频转发到已挂载的传输 socket。 */
  handleProviderAudio(pcm16: Buffer, responseId?: string): void {
    this.playback.handleProviderAudio(pcm16, responseId)
  }

  /** 提供方完成一轮 TTS 合成后，等待客户端回执或安全上限计时器排空再恢复 listening。 */
  handleSpeechFinished(responseId: string): void {
    this.playback.handleSpeechFinished(responseId)
  }

  /** 客户端确认指定 `responseId` 音频队列已播完时，立即停止排空计时器并恢复监听态。 */
  handlePlaybackDrained(responseId: string): void {
    if (this.closed || this.closing || responseId.length === 0) return
    if (responseId.startsWith(PTT_COMMIT_FRAME_PREFIX)) {
      this.setPushToTalk(false)
      return
    }
    this.playback.handlePlaybackDrained(responseId)
  }

  /**
   * Handle push-to-talk (PTT) press/release transitions: pressing interrupts ongoing TTS;
   * releasing commits buffered audio immediately without waiting for VAD silence tail.
   */
  setPushToTalk(active: boolean): void {
    if (this.closed || this.closing) return
    if (active) {
      this.inputBuffer.cancelTimer()
      this.playback.clearAudio()
      if (this.provider.sessionOwned) {
        void this.cancelSpeech().catch(() => {})
      } else {
        this.playback.revokeOmniGrant()
        this.playback.cancelSpeechInBackground()
      }
      return
    }
    // PTT released after client's 200ms audio tail: feed a 320ms silence tail to trigger server VAD commit and flush pending input!
    this.queueAudio(Buffer.alloc(10_240))
    this.inputBuffer.flushNow()
    this.handleSpeechStopped()
  }

  private commitPendingVoiceInput(pending: PendingVoiceInput): void {
    if (pending.final !== undefined) {
      if (classifyVoiceUtterance(pending.final.text) === 'greeting' && pending.delegation !== undefined) {
        if (!this.provider.sessionOwned) this.recordOmniTranscript(pending.final.text)
        if (pending.delegation.segmentId !== undefined && pending.delegation.segmentId !== pending.final.id) {
          addToBoundedSet(this.fallbackVoiceItems, pending.delegation.segmentId, 256)
        }
        this.acceptDelegation(pending.delegation.id, pending.delegation.text, pending.delegation.segmentId)
      } else {
        this.acceptFinalTranscript(pending.final.id, pending.final.text, pending.final.observedAt)
      }
    } else if (pending.delegation !== undefined) {
      if (pending.delegation.segmentId !== undefined) addToBoundedSet(this.fallbackVoiceItems, pending.delegation.segmentId, 256)
      this.acceptDelegation(pending.delegation.id, pending.delegation.text, pending.delegation.segmentId)
    }
  }

  private attachWatchFrames(): void {
    attachConsentedWatchFramesAsync({
      hostCtx: this.hostCtx,
      sessionId: this.sessionId,
      signal: this.abort.signal,
      agent: this.agent,
      isAttachable: () => !this.closed && !this.closing,
    })
  }

  private detachAudio(): void {
    const detach = this.detachAudioSocket
    this.detachAudioSocket = undefined
    this.audioSocket = undefined
    detach?.()
  }

  private queueAudio(pcm16: Buffer): void {
    if (this.closed || this.closing) return
    if (this.audioQueue.length - this.audioQueueHead >= 512) {
      this.audioQueueHead += 1
    }
    this.audioQueue.push(pcm16)
    if (this.audioDrainPromise !== undefined) return
    const provider = this.provider
    const run = async (): Promise<void> => {
      try {
        while (this.audioQueueHead < this.audioQueue.length) {
          const chunk = this.audioQueue[this.audioQueueHead]
          this.audioQueueHead += 1
          if (this.audioQueueHead > 64 && this.audioQueueHead * 2 >= this.audioQueue.length) {
            this.audioQueue.splice(0, this.audioQueueHead)
            this.audioQueueHead = 0
          }
          if (!this.closed && !this.closing) {
            await provider.sendAudio(chunk)
          }
        }
      } catch (error: unknown) {
        this.fail(error instanceof Error ? error.message : String(error))
      } finally {
        this.audioQueue.length = 0
        this.audioQueueHead = 0
        if (this.audioDrainPromise === drain) {
          this.audioDrainPromise = undefined
        }
      }
    }
    const drain = run()
    this.audioDrainPromise = drain
  }

  handleLiveEvent(event: LiveServerEvent): void {
    if (this.closed || this.closing) return
    this.syncSilentState()
    if (this.provider.sessionOwned && !['session.started', 'session.updated', 'user.speech.started', 'error'].includes(event.type)) return
    switch (event.type) {
      case 'session.started':
      case 'session.updated':
        this.traces.mark(event.type)
        this.markReady()
        break
      case 'input_transcript.added':
        this.traces.mark('first-asr')
        this.applyTranscript(event)
        break
      case 'user.speech.started': {
        if (this.provider.sessionOwned && event.itemId !== undefined
          && (this.recognized.has(event.itemId) || this.inputBuffer.speechItem === event.itemId)) return
        this.inputBuffer.speechItem = event.itemId ?? null
        this.inputBuffer.speechActivityAt = undefined
        this.inputBuffer.lastSegmentId = event.itemId
        if (this.inputBuffer.pending !== undefined) {
          if (this.traces.activeUtterance !== undefined) this.traces.activeUtterance.trace.speechStoppedAt = undefined
          this.inputBuffer.settle(this.turnContinuationMs)
        }
        if (this.provider.sessionOwned) {
          void this.cancelSpeech().catch((error: unknown) => {
            console.warn(
              '[avenlo-voice] speech cancellation failed during barge-in',
              error instanceof Error ? error.message : String(error),
            )
          })
        } else {
          this.playback.bumpCancellationGeneration()
          this.playback.clearBlockedUnsolicited()
          this.playback.revokeOmniGrant()
        }
        if (this.traces.activeUtterance?.dispatched === true || this.traces.activeUtterance?.hasAsrFinal === true) {
          this.traces.activeUtterance = undefined
        }
        // Barge-in control frame: the browser drops its queued playback tail
        // immediately, even when the user speaks quietly.
        this.playback.clearAudio()
        this.traces.mark('speech-started')
        break
      }
      case 'output_transcript.added':
        this.traces.mark('first-tts')
        this.applyTranscript(event)
        break
      case 'turn.created':
      case 'turn.delta':
      case 'turn.done':
        this.applyTranscript(event)
        break
      case 'delegation.created':
        this.traces.mark('delegation')
        this.handleDelegation(event)
        break
      case 'session.usage.updated':
      case 'rate_limits.updated':
        this.lastUsage = { source: event.type, metrics: event.metrics }
        this.emit({ type: 'usage', source: event.type, metrics: event.metrics })
        break
      case 'output_audio.delta':
        break
      case 'error':
        this.fail(event.message, event.code)
        break
      case 'unknown':
        console.log(`[avenlo-voice] unknown live event ${event.wireType}`)
        break
      default: {
        const _exhaustive: never = event
        void _exhaustive
        break
      }
    }
  }

  private handleDelegation(event: Extract<LiveServerEvent, { type: 'delegation.created' }>): void {
    if (this.seenDelegationIds.has(event.item.id)) return
    addToBoundedSet(this.seenDelegationIds, event.item.id, 256)
    let request = ''
    for (const content of event.item.content) {
      request += `${request ? '\n' : ''}${content.text}`
    }
    if (classifyVoiceUtterance(request) === 'greeting') return
    const current = this.traces.activeUtterance
    if (current?.dispatched && (this.turnSettleMs > 0 || current.hasAsrFinal || !current.hasToolDelegation)) {
      current.hasToolDelegation = true
      return
    }
    if (this.turnSettleMs > 0) {
      if (this.inputBuffer.pending === undefined) this.inputBuffer.pending = {}
      const pending = this.inputBuffer.pending
      if (pending.delegation !== undefined
        || (pending.final !== undefined && classifyVoiceUtterance(pending.final.text) === 'delegation')) {
        return
      }
      const segmentId = this.inputBuffer.lastSegmentId
      pending.delegation = { id: event.item.id, text: request, ...(segmentId === undefined ? {} : { segmentId }) }
      this.inputBuffer.settle(this.inputBuffer.speechItem === undefined ? this.turnSettleMs : this.turnContinuationMs)
      return
    }
    this.acceptDelegation(event.item.id, request)
  }

  private acceptDelegation(id: string, request: string, segmentId?: string): void {
    const current = this.traces.activeUtterance
    const utterance = current !== undefined && !current.dispatched && !current.hasToolDelegation && !current.hasAsrFinal
      ? current
      : this.traces.createUtterance()
    utterance.hasToolDelegation = true
    utterance.dispatched = true
    utterance.text = request
    const messageId = this.dispatchDelegation(id, request, utterance.trace)
    if (messageId !== undefined) {
      utterance.dispatchedMessageId = messageId
      if (segmentId !== undefined) {
        setInBoundedMap(this.fallbackDelegationMessageBySegment, segmentId, messageId, 256)
      }
    }
  }

  private dispatchDelegation(
    id: string,
    request: string,
    existingTrace?: VoiceTurnTrace,
    verifiedAsrText?: string,
  ): string | undefined {
    const input = briefLiveDelegation({ liveText: request })
    if (input === undefined) return undefined
    const context = recentTranscript(this.spoken, this.transcripts.user.text)
    const handoffBase = renderWorkerHandoff({
      input,
      transcriptDelta: context,
    })
    if (handoffBase === undefined) return undefined
    const deixis = hasVisualDeixis(request)
    const pulseTag = deixis ? readSafePulseTag(this.hostCtx) : undefined
    const handoff = pulseTag !== undefined ? `${handoffBase}\n\n${pulseTag}` : handoffBase
    this.playback.revokeOmniGrant()
    const message = buildVoiceUserMessage({
      content: [{ type: 'text', text: handoff }],
      source: { kind: PLUGIN_ID },
    })
    const messageId = String(message.id)
    if (verifiedAsrText !== undefined) {
      this.rememberVerifiedAsrMessage(messageId, verifiedAsrText)
    }
    const trace = existingTrace ?? this.traces.createTrace()
    this.traces.byMessageId.set(messageId, trace)
    const route = liveWorkRoute(this.agent.status) === 'steer'
      && readOpenTurnNumber(this.hostCtx, this.agent) !== undefined
      ? 'steer'
      : 'followup'
    const receipt = this.receiptLog.create({
      id,
      messageId,
      taskInput: input,
      handoff,
      context,
      requestKind: this.delegations.active ? 'additional' : 'new',
      route,
    })
    this.delegationPlaybackGenerations.set(id, this.playback.speechCancellationGeneration)
    this.delegations.create(id, message.id)
    this.emitReceipt(receipt)
    try {
      if (route === 'steer') this.agent.steer(message)
      else this.agent.followup(message)
      if (deixis) this.attachWatchFrames()
      if (this.delegations.active) this.emitPhase('working')
      return messageId
    } catch (error) {
      const messageText = error instanceof Error ? error.message : String(error)
      this.traces.byMessageId.delete(messageId)
      this.verifiedAsrByMessageId.delete(messageId)
      this.onDiscardVerifiedAsr?.(this.sessionId, messageId)
      this.delegationPlaybackGenerations.delete(id)
      this.delegations.discard(message.id)
      this.emitReceipt(this.receiptLog.failed(receipt.id, messageText))
      this.fail(messageText)
      return undefined
    }
  }

  private hasActiveDelegations(): boolean { return this.delegations.active }

  private handleSessionEvent(event: SessionEvent): void {
    if (this.provider.sessionOwned) {
      this.handleOwnedSessionEvent(event)
      return
    }
    if (this.closed || this.closing) return
    this.syncSilentState()
    if (event.type === 'tool/result') {
      if (this.delegations.active || this.traces.bySessionTurn.has(event.data.turn)) {
        addToBoundedSet(this.sessionTurnsWithTools, event.data.turn, 256)
        const trace = this.traces.bySessionTurn.get(event.data.turn)
        if (trace !== undefined) trace.lastToolEndAt = Date.now()
      }
      return
    }
    if (event.type === 'turn/end' && event.data.reason.kind !== 'completed') {
      void this.playback.cancelCurrentPlayback().catch((error: unknown) => {
        console.warn(
          '[avenlo-voice] speech cancellation failed after interrupted turn',
          error instanceof Error ? error.message : String(error),
        )
      })
    }
    if (!this.delegations.active) {
      if (event.type === 'turn/end') {
        this.sessionTurnsWithTools.delete(event.data.turn)
        this.traces.bySessionTurn.delete(event.data.turn)
      }
      return
    }
    if (event.type === 'assistant/message') {
      const text = textFromBlocks(event.data.message.content)
      if (hasToolCalls(event.data.message.content)) {
        addToBoundedSet(this.sessionTurnsWithTools, event.data.turn, 256)
        this.fanout(this.delegations.commentaryAudience(event.data.turn), text, 'commentary')
      } else {
        if (this.sessionTurnsWithTools.has(event.data.turn)) {
          this.traces.markToolsDone(this.traces.bySessionTurn.get(event.data.turn))
        }
        this.delegations.reply(event.data.turn, event.seq, text)
      }
      return
    }
    if (event.type === 'turn/end') {
      const trace = this.traces.bySessionTurn.get(event.data.turn)
      const usedTools = this.sessionTurnsWithTools.delete(event.data.turn)
      if (usedTools) this.traces.markToolsDone(trace)
      const results = this.delegations.end(event.data.turn)
      const receipts = results.flatMap(result => this.receiptLog.ended({
        id: result.liveId,
        turn: event.data.turn,
        ...taskReceiptOutcome(event.data.reason, result.text),
      }))
      this.playback.coordinateDelegationTurnEnd({
        turn: event.data.turn,
        reasonKind: event.data.reason.kind,
        usedTools,
        trace,
        results,
        receipts,
        spokenLogicalResults: this.spokenLogicalResults,
        getDelegationGeneration: id => this.delegationPlaybackGenerations.get(id),
        emitReceipt: (receipt, channel) => { this.emitReceipt(receipt, channel) },
        fanout: (liveIds, text, channel) => { this.fanout(liveIds, text, channel) },
      })
      for (const result of results) this.delegationPlaybackGenerations.delete(result.liveId)
      this.traces.bySessionTurn.delete(event.data.turn)
      if (!this.hasActiveDelegations() && results.length > 0) {
        this.emitPhase('listening')
      }
    }
  }

  handleFinalTranscript(id: string, text: string): void {
    if (this.closed || this.closing) return
    const seen = this.provider.sessionOwned ? this.recognized : this.dispatchedAsrIds
    if (seen.has(id)) return
    const content = text.trim()
    if (!content) return
    addToBoundedSet(seen, id, 256)
    if (this.fallbackVoiceItems.delete(id)) {
      const fallbackMessageId = this.fallbackDelegationMessageBySegment.get(id)
      if (fallbackMessageId !== undefined) {
        this.fallbackDelegationMessageBySegment.delete(id)
        this.rememberVerifiedAsrMessage(fallbackMessageId, content)
      }
      this.recordOmniTranscript(content)
      return
    }
    const observedAt = Date.now()
    if (this.inputBuffer.speechItem === id) this.inputBuffer.speechItem = undefined
    if (this.turnSettleMs === 0) {
      this.acceptFinalTranscript(id, content, observedAt)
      return
    }
    if (this.inputBuffer.pending === undefined) this.inputBuffer.pending = {}
    const pending = this.inputBuffer.pending
    const previous = pending.final
    this.inputBuffer.firstObservedAt ??= observedAt
    pending.final = previous === undefined ? { id, text: content, observedAt }
      : { id: previous.id, text: joinVoiceSegments(previous.text, content), observedAt }
    this.inputBuffer.settle(this.inputBuffer.speechItem === undefined ? this.turnSettleMs : this.turnContinuationMs)
  }

  private recordOmniTranscript(content: string): void {
    this.recordSpoken('user', content)
    try {
      presentRecognizedTranscript(this.agent.session, content)
    } catch (error: unknown) {
      console.warn('[avenlo-voice] could not record final transcript in the Session', error instanceof Error ? error.name : typeof error)
    }
  }

  private acceptFinalTranscript(id: string, content: string, now: number): void {
    const active = this.traces.activeUtterance
    const utterance = active === undefined || active.hasAsrFinal ? this.traces.createUtterance(now) : active
    utterance.trace.asrFinalAt = now
    this.traces.logTrace(
      utterance.trace,
      'asr_final',
      now,
      utterance.trace.speechStoppedAt === undefined ? ['missing=speech_stopped'] : [],
    )
    utterance.hasAsrFinal = true
    if (!this.provider.sessionOwned) {
      utterance.providerItemId = id
      this.recordOmniTranscript(content)
      if (classifyVoiceUtterance(content) === 'greeting') {
        if (!this.delegations.active) {
          const wasBlocked = this.playback.blockedUnsolicitedThisTurn
          this.playback.revokeOmniGrant()
          this.playback.grantOmniPlayback(utterance.trace)
          if (wasBlocked) {
            this.queueSend({
              type: 'session.context.append',
              channel: 'speakable',
              content: [{ type: 'input_text', text: content }],
            })
          }
        }
        return
      }
      if (utterance.dispatched) {
        utterance.text ??= content
        if (utterance.dispatchedMessageId !== undefined) {
          this.rememberVerifiedAsrMessage(utterance.dispatchedMessageId, content)
        }
        return
      }
      utterance.dispatched = true
      utterance.text = content
      this.playback.revokeOmniGrant()
      this.playback.clearAudio()
      this.playback.cancelSpeechInBackground()
      const messageId = this.dispatchDelegation(`asr:${id}`, content, utterance.trace, content)
      if (messageId !== undefined) utterance.dispatchedMessageId = messageId
      return
    }
    utterance.dispatched = true
    utterance.text = content
    const trace = utterance.trace
    const transcript: LiveTranscript = { role: 'user', text: content, turn: ++this.ownedUserTurn, final: true }
    this.lastTranscript = transcript
    this.lastReplyTextOnly = false
    this.recordSpoken('user', content)
    this.emit({ type: 'transcript', transcript })
    this.playback.revokeOmniGrant()
    this.playback.discardOwnedStreamState()
    const generation = this.playback.speechGeneration
    this.playback.resetSpeechPlayback()
    this.playback.clearAudio()
    this.playback.cancelSpeechInBackground()
    const deixis = hasVisualDeixis(content)
    const pulseTag = deixis ? readSafePulseTag(this.hostCtx) : undefined
    const messageText = pulseTag !== undefined ? `${content}\n${pulseTag}` : content
    const message = buildVoiceUserMessage({
      content: [{ type: 'text', text: messageText }],
      source: { kind: 'user', form: 'voice-final', callToken: this.callToken, transcriptId: id },
    })
    const messageId = String(message.id)
    this.sessionRequests.set(messageId, { generation, question: content, text: '', seq: -1, trace })
    this.traces.byMessageId.set(messageId, trace)
    const ok = admitAndEnqueueVoiceMessage({
      hostCtx: this.hostCtx,
      agent: this.agent,
      sessionId: this.sessionId,
      message,
      onError: (errorMessage) => {
        this.sessionRequests.delete(messageId)
        this.traces.byMessageId.delete(messageId)
        this.fail(errorMessage)
      },
    })
    if (ok) {
      if (deixis) this.attachWatchFrames()
      this.emitPhase('working')
    }
  }

  private restoreDowngradedReasoningIfNeeded(): void {
    const baseline = this.downgradedReasoningBaseline
    this.downgradedReasoningBaseline = undefined
    if (
      !this.provider.sessionOwned
      || baseline === undefined
      || !baseline.headerRewritten
      || this.userChangedModelSelectionDuringCall
    ) {
      return
    }
    const currentHeader = readRequestHeader(this.agent)
    if (
      currentHeader === undefined
      || currentHeader.config.provider !== baseline.provider
      || currentHeader.config.model !== baseline.model
      || currentHeader.config.reasoningEffort !== baseline.loweredEffort
    ) {
      return
    }
    installPendingReasoningRestore(this.agent, baseline)
  }

  private handleOwnedSessionEvent(event: SessionEvent): void {
    if (this.closed || this.closing) return
    if (event.type === 'model/selection') {
      this.userChangedModelSelectionDuringCall = true
      this.downgradedReasoningBaseline = undefined
      return
    }
    if (event.type === 'request/header') {
      const baseline = this.downgradedReasoningBaseline
      if (baseline !== undefined) {
        const { provider, model, reasoningEffort } = event.data.header.config
        if (provider === baseline.provider && model === baseline.model && reasoningEffort === baseline.loweredEffort) {
          baseline.headerRewritten = true
        } else if (provider !== baseline.provider || model !== baseline.model) {
          this.downgradedReasoningBaseline = undefined
        }
      }
      return
    }
    if (event.type === 'tool/result') {
      addToBoundedSet(this.sessionTurnsWithTools, event.data.turn, 256)
      const trace = this.traces.bySessionTurn.get(event.data.turn)
      if (trace !== undefined) trace.lastToolEndAt = Date.now()
      return
    }
    if (event.type === 'assistant/message') {
      const toolCalls = hasToolCalls(event.data.message.content)
      if (toolCalls) addToBoundedSet(this.sessionTurnsWithTools, event.data.turn, 256)
      const text = toolCalls ? '' : textFromBlocks(event.data.message.content).trim()
      if (!toolCalls && text && this.sessionTurnsWithTools.has(event.data.turn)) {
        this.traces.markToolsDone(this.traces.bySessionTurn.get(event.data.turn))
      }
      for (const request of this.sessionRequests.values()) {
        if (request.turn === event.data.turn && event.seq > request.seq) {
          request.text = text
          request.seq = event.seq
        }
      }
    } else if (event.type === 'turn/end') {
      const trace = this.traces.bySessionTurn.get(event.data.turn)
      this.traces.bySessionTurn.delete(event.data.turn)
      const turnUsedTools = this.sessionTurnsWithTools.delete(event.data.turn)
      const matches = [...this.sessionRequests.entries()].filter(([, request]) => request.turn === event.data.turn)
      const claimed = this.claimedInputs.get(event.data.turn)
      this.claimedInputs.delete(event.data.turn)
      for (const [id] of matches) {
        this.sessionRequests.delete(id)
        this.traces.byMessageId.delete(id)
      }
      const current = matches.find(([, request]) => request.generation === this.playback.speechGeneration)
      const streamState = this.playback.takeOwnedStreamForTurn(event.data.turn)
      if (event.data.reason.kind !== 'completed') {
        const hadPrewarmedOrActiveStream = this.playback.abandonStreamOnIncompleteTurn(streamState)
        if (turnUsedTools) this.traces.markToolsDone(trace)
        if (current !== undefined) {
          void this.playback.cancelCurrentPlayback().catch((error: unknown) => {
            console.warn(
              '[avenlo-voice] speech cancellation failed after aborted turn',
              error instanceof Error ? error.message : String(error),
            )
          })
        } else {
          if (hadPrewarmedOrActiveStream) this.playback.cancelSpeechInBackground()
          this.settleOwnedIdlePhase()
        }
        return
      }
      // Every claimed input must belong to this call; mixed turns cannot be attributed safely.
      if (event.data.turn === this.preexistingTurn || !claimed || !current
        || claimed.size !== matches.length || !matches.every(([id]) => claimed.has(id))) {
        if (streamState !== undefined) this.playback.abortStepStreamSpeech(streamState)
        this.settleOwnedIdlePhase()
        return
      }
      const finalText = current[1].text
      if (!finalText) {
        if (streamState !== undefined) this.playback.abortStepStreamSpeech(streamState)
        this.settleOwnedIdlePhase()
        return
      }
      const transcript: LiveTranscript = { role: 'assistant', text: finalText, turn: ++this.ownedAssistantTurn, final: true }
      this.lastTranscript = transcript
      this.recordSpoken('assistant', finalText)
      this.emit({ type: 'transcript', transcript })
      if (this.syncSilentState()) {
        this.settleOwnedIdlePhase()
        return
      }
      if (turnUsedTools) this.traces.markToolsDone(trace)
      this.playback.speakCompletedOwnedTurn({
        generation: current[1].generation,
        streamState,
        questions: matches.map(([, request]) => request.question),
        finalText,
        trace,
      })
    }
  }

  private canStreamOwnedTurn(turn: number): { generation: number; trace: VoiceTurnTrace | undefined } | undefined {
    if (this.closed || this.closing || !this.provider.sessionOwned || typeof this.provider.speakSegment !== 'function') {
      return undefined
    }
    if (turn === this.preexistingTurn || this.syncSilentState()) return undefined
    const claimed = this.claimedInputs.get(turn)
    if (claimed === undefined || claimed.size === 0) return undefined
    const matches = [...this.sessionRequests.entries()].filter(([, request]) => request.turn === turn)
    if (claimed.size !== matches.length || !matches.every(([id]) => claimed.has(id))) return undefined
    const current = matches.find(([, request]) => request.generation === this.playback.speechGeneration)
    if (current === undefined) return undefined
    return { generation: current[1].generation, trace: this.traces.bySessionTurn.get(turn) ?? current[1].trace }
  }

  private fanout(liveIds: readonly string[], text: string, channel: LiveContextChannel = 'speakable'): void {
    if (this.syncSilentState()) return
    const trimmed = text.trim()
    if (!trimmed || liveIds.length === 0) return
    for (const liveId of liveIds) {
      const chunks = chunkLiveContext(trimmed)
      for (const [index, chunk] of chunks.entries()) {
        const chunkChannel = index < chunks.length - 1 ? 'commentary' : channel
        this.queueSend(buildDelegationContextAppend(liveId, chunk, chunkChannel))
      }
    }
  }

  private applyTranscript(event: LiveServerEvent): void {
    const result = ingestLiveEvent(this.transcripts, event)
    if (result === null) return
    const updates = Array.isArray(result) ? result : [result]
    for (const update of updates) {
      this.transcripts = update.state
      const duplicate = this.lastTranscript?.role === update.emit.role
        && this.lastTranscript.turn === update.emit.turn
        && this.lastTranscript.text === update.emit.text
        && this.lastTranscript.final === update.emit.final
      if (!duplicate) {
        this.lastTranscript = update.emit
        this.emit({ type: 'transcript', transcript: update.emit })
        const phase = livePhaseForSpeech({
          backendWorking: this.delegations.active,
          role: update.emit.role,
          final: update.emit.final,
        })
        if (phase !== undefined && !(phase === 'speaking' && this.syncSilentState())) this.emitPhase(phase)
      }
      if (!update.present) continue
      if (update.present.role === 'assistant' && !this.playback.hasValidOmniGrant()) continue
      this.recordSpoken(update.present.role, update.present.text)
      try {
        presentFinalTranscript(this.agent.session, {
          role: update.present.role,
          text: update.present.text,
          backendWorking: this.delegations.active,
        })
      } catch {
        // Conversation present must not take down the live call.
      }
    }
  }

  private recordSpoken(role: 'user' | 'assistant', rawText: string): void {
    const text = rawText.trim()
    if (text.length === 0) return
    const last = this.spoken.at(-1)
    if (last !== undefined && last.role === role && last.text === text) return
    this.spoken.push({ role, text })
    if (this.spoken.length > 64) {
      this.spoken.splice(0, this.spoken.length - 64)
    }
  }

  private scheduleHangupPrecipitation(): void {
    if (this.precipitatedOnClose) return
    this.precipitatedOnClose = true
    if (this.spoken.length === 0) return
    const snapshot = this.spoken.slice()
    const hostCtx = this.hostCtx
    const sessionId = this.sessionId
    const callId = this.callId
    const onSettled = this.onCallTranscriptSettled
    queueMicrotask(() => {
      void precipitateVoiceCallOnHangup({
        ctx: hostCtx,
        sessionId,
        callId,
        spoken: snapshot,
        ...(onSettled === undefined ? {} : { onSettled }),
      }).catch(() => undefined)
    })
  }

  private queueSend(message: LiveClientMessage): void {
    if (this.closed) return
    this.sendQueue.push(message)
    if (this.sendDrainPromise !== undefined) return
    const provider = this.provider
    const run = async (): Promise<void> => {
      try {
        while (this.sendQueueHead < this.sendQueue.length) {
          const next = this.sendQueue[this.sendQueueHead]
          this.sendQueueHead += 1
          if (this.sendQueueHead > 64 && this.sendQueueHead * 2 >= this.sendQueue.length) {
            this.sendQueue.splice(0, this.sendQueueHead)
            this.sendQueueHead = 0
          }
          if (!this.closed) {
            await provider.send(next)
          }
        }
      } catch (error: unknown) {
        this.fail(error instanceof Error ? error.message : String(error))
      } finally {
        this.sendQueue.length = 0
        this.sendQueueHead = 0
        if (this.sendDrainPromise === drain) {
          this.sendDrainPromise = undefined
        }
      }
    }
    const drain = run()
    this.sendDrainPromise = drain
  }

  private settleOwnedIdlePhase(): void {
    if (
      this.provider.sessionOwned
      && this.sessionRequests.size === 0
      && !this.delegations.active
      && this.phase === 'working'
      && !this.playback.hasActiveResponse
    ) {
      this.emitPhase('listening')
    }
  }

  handleSilentChanged(silent: boolean): void {
    if (this.closed || this.closing) return
    this.silence.applySilentEvent(
      silent,
      () => this.hasActivePlaybackOrDrain(),
      () => { this.playback.handleSilentBecameActive() },
      (next) => { this.emit({ type: 'silent', silent: next }) },
    )
  }

  private hasActivePlaybackOrDrain(): boolean {
    return this.playback.hasActiveDrainTimer || this.playback.hasActiveResponse || this.phase === 'speaking'
  }

  private syncSilentState(): boolean {
    return this.silence.sync(
      () => this.hasActivePlaybackOrDrain(),
      () => { this.playback.handleSilentBecameActive() },
      (next) => { this.emit({ type: 'silent', silent: next }) },
    )
  }

  private emitPhase(phase: LivePhase): void {
    if (this.phase === phase) return
    this.phase = phase
    this.syncVoiceDomain()
    this.emit({ type: 'phase', phase })
  }

  private syncVoiceDomain(): void {
    if (this.closed || this.closing || this.voiceDomain === undefined) return
    const payload = buildVoiceDomainState({
      provider: this.provider.kind,
      phase: this.phase,
      sessionId: this.sessionId,
      sessionOwned: this.provider.sessionOwned === true,
      hasActiveWork: this.delegations.active || this.sessionRequests.size > 0,
    })
    const nextJson = JSON.stringify(payload)
    if (nextJson === this.lastDomainJson) return
    this.lastDomainJson = nextJson
    this.voiceDomain.write(payload)
  }

  private emitReceipt(receipt: LiveTaskReceipt | undefined, channel?: LiveContextChannel): void {
    if (!receipt) return
    this.emit({ type: 'task-receipt', receipt })
    const active = this.receiptLog.snapshot().filter(item => item.status === 'queued' || item.status === 'running')
    const status = formatReceiptStatusMessage(receipt, active)
    this.fanout([receipt.id], status, channel ?? (isCommentaryReceiptStatus(receipt.status) ? 'commentary' : 'speakable'))
  }

  private markReady(): void {
    if (this.ready) return
    this.ready = true
    this.emit({ type: 'ready' })
    if (this.phase === 'connecting') this.emitPhase('listening')
  }

  fail(message: string, code?: LiveConnectionCode): void {
    if (this.closed || this.closing) return
    this.terminalError = new Error(message)
    this.phase = 'error'
    for (const receipt of this.receiptLog.stopTracking()) this.emitReceipt(receipt)
    this.emit({ type: 'error', message, ...(code === undefined ? {} : { code }) })
    this.terminalClose = this.close()
    void this.terminalClose.catch(() => {
      // The registry retains the call for an explicit retry if teardown failed.
      console.warn('[avenlo-voice] provider close remains unconfirmed')
    })
  }

  private emit(event: LiveUiEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // UI listeners must not take down the live call.
      }
    }
  }
}

function closeIncomingAudioSocket(socket: Duplex | WebSocket): void {
  const record = socket as Partial<{
    readyState: number
    close(code?: number, reason?: string): void
    terminate(): void
    destroy(): void
    end(): void
  }>
  if (record.readyState === 0 && typeof record.terminate === 'function') {
    try {
      record.terminate()
      return
    } catch {
      // Fall through to other teardown hooks if terminate throws.
    }
  }
  if (typeof record.close === 'function') {
    try {
      record.close(1000, 'call closed')
      return
    } catch {
      // Fall back to forced teardown below.
    }
  }
  if (typeof record.terminate === 'function') {
    try {
      record.terminate()
      return
    } catch {
      // Ignore best-effort close error on rejected audio socket.
    }
  }
  if (typeof record.destroy === 'function') {
    try {
      record.destroy()
      return
    } catch {
      // Ignore best-effort destroy error on rejected duplex stream.
    }
  }
  if (typeof record.end === 'function') {
    try {
      record.end()
    } catch {
      // Ignore best-effort stream end error on rejected duplex stream.
    }
  }
}
