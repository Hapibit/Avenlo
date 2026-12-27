import { randomUUID } from 'node:crypto'
import type { Duplex } from 'node:stream'
import type WebSocket from 'ws'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-plugin-state'
import type {} from '@deepseek-ai/dsh-workspace'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { AliyunVoiceProvider } from './aliyun/client.js'
import {
  logVoiceController,
  type LiveCallHandle,
  type LiveCallProviderOptions,
  type LiveCallSessionOptions,
  type LiveCallStart,
} from './controller-call-helpers.js'
import {
  createPendingProviderEvents,
  openVoiceDomain,
  type PendingProviderEventTarget,
  type VoiceDomainBinding,
} from './controller-helpers.js'
import type { LiveUiEvent } from './events.js'
import { LiveVoiceError, voiceConnectionError } from './failure.js'
import { addBoundedSetEntry, pickDefined, setBoundedMapEntry } from './host-utils.js'
import { renderLiveInstructions } from './prompts.js'
import type { VoiceProvider, VoiceTransport } from './provider/types.js'
import { createRealtimeFrameReader } from './realtime-frame.js'
import { resolveLiveVoice } from './voices.js'

const VERIFIED_ASR_MAX_SESSIONS = 64
const VERIFIED_ASR_MAX_PER_SESSION = 128
const VERIFIED_ASR_TTL_MS = 24 * 60 * 60_000

/** 注册表管理单路实时通话会话时依赖的最小控制接口。 */
export interface LiveCallSessionControl extends PendingProviderEventTarget {
  readonly callToken: string
  readonly callId: string
  readonly answer: string | undefined
  readonly transport: VoiceTransport
  readonly voice: string
  readonly sessionId: string
  blocksReplacement(incomingSessionId: string, incomingSkydive: boolean): boolean
  connect(): Promise<void>
  refreshInstructions(): Promise<void>
  verifiedAsrTextForMessage(messageId: string): string | undefined
  currentSkydiveInstruction(messageId: string): string | undefined
  throwIfTerminated(): void
  waitForTerminalClose(): Promise<void>
  subscribe(listener: (event: LiveUiEvent) => void): () => void
  cancelSpeech(): Promise<void>
  close(): Promise<void>
  attachAudio(socket: Duplex | WebSocket): void
  handlePlaybackDrained(responseId: string): void
  setPushToTalk(active: boolean): void
  handleSilentChanged(silent: boolean): void
  isSkydiveCall(): boolean
  requestToolHangup(params: { readonly reason?: string; readonly immediate?: boolean }): boolean
}

/** 串行托管本进程活跃实时语音通话、会话级 `pluginState` 域与委托核验状态的基础注册表。 */
export class LiveCallRegistryBase {
  private readonly calls = new Map<string, LiveCallSessionControl>()
  private readonly confirmedStops = new Set<string>()
  private readonly verifiedAsrBySession = new Map<string, Map<string, { readonly text: string; readonly at: number }>>()
  private operationTail: Promise<void> = Promise.resolve()
  private readonly aliyunProvider: VoiceProvider
  private readonly turnSettleMs: number
  private readonly turnContinuationMs: number

  constructor(
    private readonly resolveAgent: (sessionId: string) => Agent | undefined,
    private readonly opts: LiveCallProviderOptions,
    private readonly createSession: (options: LiveCallSessionOptions) => LiveCallSessionControl,
  ) {
    this.aliyunProvider = opts.aliyun ?? new AliyunVoiceProvider(opts.env ?? process.env)
    this.turnSettleMs = opts.turnSettleMs ?? 0
    this.turnContinuationMs = Math.max(this.turnSettleMs, opts.turnContinuationMs ?? 3_000)
  }

  /**
   * 独占开启指定根会话的实时通话。涉及控屏跨会话切换时，拒绝抢占仍在使用的音频通道。
   * @param input - 目标会话 ID、可选音色、恢复判断与拨号取消信号。
   * @returns 已连接就绪的通话句柄。
   */
  start(input: LiveCallStart): Promise<LiveCallHandle> {
    return this.enqueue(() => this.startExclusive(input))
  }

  private async startExclusive(input: LiveCallStart): Promise<LiveCallHandle> {
    input.signal?.throwIfAborted()
    // The client checks its own calls only. A second window shares this serialized registry.
    for (const call of this.calls.values()) {
      if (call.blocksReplacement(input.sessionId, input.skydive === true)) throw voiceConnectionError('CALL_BUSY')
    }
    const sessionId = brandString<SessionId>(input.sessionId)
    this.requireUnarchivedSession(sessionId)
    let agent = this.resolveAgent(input.sessionId)
    if (agent === undefined && input.canResume?.() === true) agent = await this.resumeRootAgent(sessionId)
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
      const prepared = await this.opts.prepareDial?.({
        sessionId: input.sessionId, voice: input.voice, signal: abort.signal,
        ...(input.skydive ? { skydive: true } : {}),
      })
      input.signal?.throwIfAborted()
      const voice = prepared?.voice ?? (await this.opts.resolveVoice?.(input.voice)) ?? resolveLiveVoice(input.voice)
      input.signal?.throwIfAborted()
      const provider = prepared?.provider ?? this.aliyunProvider
      const sessionOwned = prepared?.sessionOwned ?? provider.sessionOwned === true
      if (input.skydive && provider.kind !== 'aliyun') {
        throw voiceConnectionError('SKYDIVE_REALTIME_REQUIRED')
      }
      const eventBridge = createPendingProviderEvents()
      const usesWebRtc = input.transport === 'aliyun-webrtc'
      const readScreenFrame = input.skydive && input.shareScreen && !usesWebRtc && !sessionOwned && this.opts.ctx
        ? createRealtimeFrameReader(this.opts.ctx, input.sessionId, abort.signal, { allowScreenTarget: true }) : undefined
      const instructionOptions = input.skydive
        ? { skydive: true as const, ...(input.shareScreen && (usesWebRtc || readScreenFrame) ? { shareScreen: true } : {}) } : undefined
      const instructionsProvider = this.opts.instructions
      let dialInstructionsBuilt = false
      const buildInstructions = instructionsProvider
        ? () => {
          const isRefresh = dialInstructionsBuilt
          dialInstructionsBuilt = true
          const opts = isRefresh ? { ...instructionOptions, refresh: true } : instructionOptions
          return opts === undefined
            ? instructionsProvider(input.sessionId)
            : instructionsProvider(input.sessionId, opts)
        }
        : () => (instructionOptions === undefined ? renderLiveInstructions() : renderLiveInstructions('', instructionOptions))
      const instructions = sessionOwned ? '' : await buildInstructions()
      input.signal?.throwIfAborted()
      this.requireUnarchivedSession(sessionId)
      const providerSession = await provider.start({
        sessionId: input.sessionId,
        realtimeSessionId: randomUUID(),
        ...pickDefined({
          skydive: input.skydive,
          transport: input.transport,
          offerSdp: input.offerSdp,
          readScreenFrame,
        }),
        voice,
        instructions,
        signal: abort.signal,
      }, eventBridge.events)
      let voiceDomain: VoiceDomainBinding | undefined
      try {
        input.signal?.throwIfAborted()
        if (input.skydive && providerSession.kind !== 'aliyun') throw voiceConnectionError('SKYDIVE_REALTIME_REQUIRED')
        voiceDomain = await openVoiceDomain({ hostCtx: this.opts.ctx, pluginState: this.opts.pluginState, sessionId: input.sessionId })
      } catch (error) {
        await providerSession.close().catch((closeErr: unknown) => {
          logVoiceController(this.opts.ctx, 'warn', '[avenlo-voice] superseded provider close remains unconfirmed', closeErr)
        })
        throw error
      }
      const callToken = randomUUID()
      const sessionRef: { current?: LiveCallSessionControl } = {}
      const session = this.createSession({
        callToken,
        callId: providerSession.callId,
        answer: providerSession.answer,
        transport: providerSession.transport,
        voice,
        sessionId: input.sessionId,
        skydive: input.skydive,
        ...(input.skydive ? { shareScreen: input.shareScreen === true } : {}),
        agent,
        provider: providerSession,
        abort,
        voiceDomain,
        hostCtx: this.opts.ctx,
        buildInstructions,
        initialInstructions: instructions,
        turnSettleMs: input.skydive === true ? Math.min(this.turnSettleMs, 60) : this.turnSettleMs,
        turnContinuationMs: this.turnContinuationMs,
        onVerifiedAsr: (sid, messageId, rawAsrText) => { this.recordVerifiedAsr(sid, messageId, rawAsrText) },
        onDiscardVerifiedAsr: (sid, messageId) => { this.deleteVerifiedAsrMessage(sid, messageId) },
        onRequestHangup: () => (sessionRef.current ? this.closeTracked(callToken, sessionRef.current) : Promise.resolve()),
        onCallTranscriptSettled: this.opts.onCallTranscriptSettled,
      })
      sessionRef.current = session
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
        } catch (closeError) {
          throw new AggregateError([error, closeError], 'live call setup and cleanup failed')
        }
        throw error
      }
      return this.toHandle(session)
    } finally {
      input.signal?.removeEventListener('abort', onCallerAbort)
    }
  }

  private toHandle(session: LiveCallSessionControl): LiveCallHandle {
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
    if (this.opts.ctx?.get('workspaceRegistry')?.archivedSessionIds.includes(sessionId)) {
      throw new LiveVoiceError('session-unavailable', 409, 'The selected Session is unavailable for live voice.')
    }
  }

  private async resumeRootAgent(sessionId: SessionId): Promise<Agent | undefined> {
    const controller = this.opts.ctx?.get('sessionController')
    if (controller === undefined) return
    const result = await controller.resolveAgent(sessionId)
    if ('error' in result || result.agent.session.id !== sessionId) return
    return this.opts.ctx?.get('agents')?.list().find(agent =>
      agent.session.header.origin !== 'subagent' && agent === result.agent)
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

  /**
   * 检查本进程是否保留指定通话已完成关闭的确认记录。
   * @param callToken - 通话身份。
   * @returns 本进程是否保留该通话已完成关闭的证明。
   */
  isStopConfirmed(callToken: string): boolean { return this.confirmedStops.has(callToken) }

  /**
   * 查找并关闭归属指定根会话且尚未关闭的活跃通话，保持 `confirmedStops` 与会话关闭状态一致。
   * @param sessionId - 根会话标识。
   */
  async closeSession(sessionId: string): Promise<void> {
    if (!sessionId) return
    const closeMatching = async (): Promise<void> => {
      const matching = [...this.calls.entries()].filter(([, session]) => session.sessionId === sessionId)
      await Promise.all(matching.map(([token, session]) => this.closeTracked(token, session)))
    }
    await closeMatching()
    await this.enqueue(closeMatching)
  }

  private async closeTracked(callToken: string, session: LiveCallSessionControl): Promise<void> {
    await session.close()
    if (this.calls.get(callToken) !== session) return
    this.calls.delete(callToken)
    addBoundedSetEntry(this.confirmedStops, callToken, 128)
  }

  /**
   * 关闭当前托管的全部活跃实时语音通话。
   * @returns 全部通话完成关闭与资源释放。
   */
  async closeAll(): Promise<void> { await this.enqueue(() => this.closeCurrentCalls()) }

  /**
   * 遍历所有活跃非 `sessionOwned` 通话，在连接已就绪时防抖合并发送最新 `instructions` 的 `session.update`。
   * @returns 全部活跃通话指令刷新任务排入或跳过后完成。
   */
  async refreshMemoryInstructions(): Promise<void> {
    await Promise.all([...this.calls.values()].map(session => session.refreshInstructions()))
  }

  /**
   * 向所有活跃通话推送显式静默状态变化，在静默开启时立即中止排空期音频并下发 `clear-audio`。
   * @param silent - 搭子最新显式静默状态。
   */
  handleSilentChanged(silent: boolean): void {
    for (const session of this.calls.values()) session.handleSilentChanged(silent)
  }

  /**
   * 查询当前是否存在活跃实时通话。
   * @param sessionId - 可选根会话标识；省略时检查任意会话。
   * @returns 存在匹配活跃通话时返回 `true`。
   */
  hasActiveCall(sessionId?: string): boolean {
    if (sessionId === undefined) return this.calls.size > 0
    for (const call of this.calls.values()) { if (call.sessionId === sessionId) return true }
    return false
  }

  /**
   * 查询指定根会话当前活跃通话是否为 Skydive 控屏语音通话。
   * @param sessionId - 根会话标识。
   * @returns 存在匹配的 Skydive 活跃通话时返回 `true`。
   */
  isSkydiveCall(sessionId: string): boolean {
    for (const call of this.calls.values()) {
      if (call.sessionId === sessionId && call.isSkydiveCall()) return true
    }
    return false
  }

  /**
   * 响应静态注册的 `avenlo_voice_hangup` 工具调用，向指定根会话当前活跃通话请求优雅或立即挂断。
   * @param sessionId - 根会话标识。
   * @param params - 工具参数（挂断原因与是否立即挂断）。
   * @returns 命中活跃通话并受理挂断请求时返回 `true`。
   */
  requestToolHangup(sessionId: string, params: { readonly reason?: string; readonly immediate?: boolean }): boolean {
    for (const call of this.calls.values()) {
      if (call.sessionId === sessionId) return call.requestToolHangup(params)
    }
    return false
  }

  /**
   * 查询当前活跃实时通话数量。
   * @returns 活跃通话总数。
   */
  activeCallCount(): number { return this.calls.size }

  private recordVerifiedAsr(sessionId: string, messageId: string, rawAsrText: string, now = Date.now()): void {
    const trimmed = rawAsrText.trim()
    if (!sessionId || !messageId || !trimmed) return
    const sessionMap = this.verifiedAsrBySession.get(sessionId) ?? new Map<string, { readonly text: string; readonly at: number }>()
    for (const [id, entry] of sessionMap) { if (now - entry.at > VERIFIED_ASR_TTL_MS) sessionMap.delete(id) }
    setBoundedMapEntry(this.verifiedAsrBySession, sessionId, sessionMap, VERIFIED_ASR_MAX_SESSIONS)
    setBoundedMapEntry(sessionMap, messageId, { text: trimmed, at: now }, VERIFIED_ASR_MAX_PER_SESSION)
  }

  private deleteVerifiedAsrMessage(sessionId: string, messageId: string): void {
    if (!sessionId || !messageId) return
    const sessionMap = this.verifiedAsrBySession.get(sessionId)
    if (sessionMap === undefined) return
    sessionMap.delete(messageId)
    if (sessionMap.size === 0) this.verifiedAsrBySession.delete(sessionId)
  }

  /**
   * 清理指定根会话在内存中保留的已核验 ASR 原文映射（供 `session/disposed` 调用）。
   * @param sessionId - 已销毁的根会话标识。
   */
  clearVerifiedAsrForSession(sessionId: string): void { if (sessionId) this.verifiedAsrBySession.delete(sessionId) }

  /**
   * 清空进程内所有会话保留的已核验 ASR 原文映射（供插件卸载清理调用）。
   */
  clearAllVerifiedAsr(): void { this.verifiedAsrBySession.clear() }

  /**
   * 核验尚未被替代或撤回的控屏话语，不查询通话历史。
   * @param sessionId - 控屏根会话标识。
   * @param messageId - 本次语音派发的消息标识。
   * @returns 仍有效的 ASR 原文，其他情况返回 `undefined`。
   */
  currentSkydiveInstruction(sessionId: string, messageId: string): string | undefined {
    for (const call of this.calls.values()) {
      if (call.sessionId === sessionId) return call.currentSkydiveInstruction(messageId)
    }
    return undefined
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
    const entry = sessionMap?.get(messageId)
    if (entry !== undefined) {
      if (Date.now() - entry.at <= VERIFIED_ASR_TTL_MS && entry.text.trim().length > 0) return entry.text
      this.deleteVerifiedAsrMessage(sessionId, messageId)
    }
    for (const call of this.calls.values()) {
      if (call.sessionId !== sessionId) continue
      const verified = call.verifiedAsrTextForMessage(messageId)
      if (verified !== undefined && verified.trim().length > 0) return verified
    }
    return undefined
  }

  private async closeCurrentCalls(): Promise<void> {
    await Promise.all([...this.calls.entries()].map(([token, session]) => this.closeTracked(token, session)))
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operationTail.then(operation)
    // The public caller still receives the original rejection, while the tail
    // always recovers so one failed dial cannot poison later starts/shutdown.
    this.operationTail = result.then(() => undefined, () => undefined)
    return result
  }
}
