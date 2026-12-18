import type { VoiceCallIntent } from '../kinds.js'
import type { LiveVoice } from '../voices.js'
import {
  startSingleUtteranceRecorder,
  type SingleUtteranceRecorder,
  type SingleUtteranceRecorderOptions,
} from './ptt-recorder.js'
import {
  startStreamingAsrSession,
  StreamingAsrError,
  type StreamingAsrOptions,
  type StreamingAsrSession,
} from './streaming-asr.js'
import { LiveVoiceStopFence, loadVoice, saveVoice } from './session-helpers.js'

export {
  startStreamingAsrSession,
  StreamingAsrError,
  type StreamingAsrOptions,
  type StreamingAsrSession,
}

const voiceHub = new Set<() => void>()

/**
 * 读取浏览器持久化存储中的当前实时语音默认音色。
 * @returns 已解析的有效音色标识。
 */
export function storedLiveVoice(): LiveVoice {
  return loadVoice()
}

/**
 * 订阅浏览器全局实时语音音色偏好变更事件。
 * @param listener - 音色更新时触发的回调。
 * @returns 解除订阅的清理函数。
 */
export function subscribeStoredVoice(listener: () => void): () => void {
  voiceHub.add(listener)
  return () => { voiceHub.delete(listener) }
}

/**
 * 持久化新的实时语音音色偏好并通知同一客户端内所有空闲语音会话。
 * @param voice - 用户选择的实时语音音色标识。
 */
export function chooseStoredVoice(voice: LiveVoice): void {
  saveVoice(voice)
  for (const listener of voiceHub) listener()
}

/** Presentation ownership stays on the client. It never grants access to the microphone or desktop. */
export type CallLaunchIntent = VoiceCallIntent & { readonly pet?: true; readonly petId?: string }

/**
 * 根据拨号意图归一化客户端通话归属表面（普通聊天、桌宠或控屏 Skydive）。
 * @param intent - 客户端通话启动意图。
 * @returns 归一化后的通话归属表面标识。
 */
export function callOwnerOf(intent: CallLaunchIntent): 'chat' | 'skydive' | 'pet' {
  return intent.skydive ? 'skydive' : intent.pet ? 'pet' : 'chat'
}

/** 同一 Client 所有实时语音会话的只读活动状态。 */
export interface LiveVoiceActivity {
  /** 所有会话均 idle 且关闭已确认；销毁后为 false。 */
  idle: boolean
  /** 是否有会话处于通话静音。不是全局持久静音设置。 */
  muted: boolean
  stopState: 'clear' | 'pending' | 'unknown'
}

/** `LiveVoiceOwnerBase` 托管单会话客户端实例所需的最小契约。 */
export interface ManagedLiveClientSession {
  readonly snapshot: { readonly phase: string; readonly muted: boolean }
  readonly callOwner: 'chat' | 'skydive' | 'pet'
  ownedBy(intent: CallLaunchIntent): boolean
  subscribe(listener: () => void): () => void
  dispose(): void
  stop(): Promise<void>
  stopConfirmed(): Promise<void>
  setPushToTalk(active: boolean, intent?: CallLaunchIntent): Promise<void>
  panicStopLocal(): void
}

/** 拥有同一 Client 中按 Session 唯一的语音会话及其停止门槛的基础实现。 */
export class LiveVoiceOwnerBase<TSession extends ManagedLiveClientSession> {
  private readonly sessions = new Map<string, TSession>()
  /** 所有 Session 共用的停止确认门槛。 */
  readonly stopFence = new LiveVoiceStopFence()
  private readonly listeners = new Set<(activity: LiveVoiceActivity) => void>()
  private readonly sessionUnsubscribers = new Map<string, () => void>()
  private readonly unsubscribeFence = this.stopFence.subscribe(() => { this.notifyActivity() })
  private disposed = false

  constructor(
    private readonly createSession: (
      sessionId: string,
      stopFence: LiveVoiceStopFence,
      canDial: (intent: CallLaunchIntent) => boolean,
      prepareDial?: (intent: CallLaunchIntent) => Promise<void> | undefined,
    ) => TSession,
  ) {}

  /**
   * 汇总此 Client 的所有会话及停止确认状态。
   * @returns 当前聚合活动状态快照。
   */
  get activity(): LiveVoiceActivity {
    const snapshots = [...this.sessions.values()].map(session => session.snapshot)
    const stopState = this.stopFence.state
    return {
      idle: !this.disposed && stopState === 'clear' && snapshots.every(state => state.phase === 'idle'),
      muted: snapshots.some(state => state.muted),
      stopState,
    }
  }

  /**
   * 订阅聚合语音活动状态变化。
   * @param listener - 同步接收当前状态和后续变化。
   * @returns 解除监听函数。
   */
  subscribeActivity(listener: (activity: LiveVoiceActivity) => void): () => void {
    if (this.disposed) { listener(this.activity); return () => {} }
    this.listeners.add(listener); listener(this.activity)
    return () => { this.listeners.delete(listener) }
  }

  private notifyActivity(): void {
    const state = this.activity
    for (const listener of this.listeners) {
      try { listener(state) } catch (error) { console.warn('voice: activity observer failed', error instanceof Error ? error.name : typeof error) }
    }
  }

  private canDialSession(sessionId: string, intent: CallLaunchIntent): boolean {
    const incomingOwner = callOwnerOf(intent)
    for (const [id, session] of this.sessions) {
      if (id === sessionId || session.snapshot.phase === 'idle') continue
      if (session.callOwner === 'chat' && incomingOwner === 'chat') continue
      return false
    }
    return true
  }

  /** 在 `chat -> chat` 切换拨号前先停止旧聊天会话，避免本地麦克风与 AudioContext 短暂双开重叠；无冲突时同步返回 `undefined` 以保留用户手势同步路径。 */
  private prepareDialSession(sessionId: string, intent: CallLaunchIntent): Promise<void> | undefined {
    if (callOwnerOf(intent) !== 'chat') return undefined
    const conflicting: TSession[] = []
    for (const [id, session] of this.sessions) {
      if (
        id !== sessionId
        && session.snapshot.phase !== 'idle'
        && session.snapshot.phase !== 'connecting'
        && session.callOwner === 'chat'
      ) {
        conflicting.push(session)
      }
    }
    if (conflicting.length === 0) return undefined
    return (async () => {
      for (const session of conflicting) {
        await session.stop()
      }
    })()
  }

  /** 释放聚合监听并关闭所有活跃语音会话，销毁后的状态保持不可用。 */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const unsubscribe of this.sessionUnsubscribers.values()) unsubscribe()
    this.sessionUnsubscribers.clear()
    for (const session of this.sessions.values()) session.dispose()
    this.sessions.clear()
    this.notifyActivity()
    this.listeners.clear()
    this.unsubscribeFence()
  }

  /**
   * 取得（或惰性创建）指定 Session 对应的客户端语音会话实例。
   * @param sessionId - 原 Session 身份。
   * @returns 此拥有者为该 Session 保留的唯一客户端实例。
   */
  sessionOf(sessionId: string): TSession {
    if (this.disposed) throw new Error('Live voice owner disposed')
    const existing = this.sessions.get(sessionId)
    if (existing !== undefined) return existing
    const created = this.createSession(
      sessionId,
      this.stopFence,
      intent => this.canDialSession(sessionId, intent),
      intent => this.prepareDialSession(sessionId, intent),
    )
    this.sessions.set(sessionId, created)
    this.sessionUnsubscribers.set(sessionId, created.subscribe(() => { this.notifyActivity() }))
    return created
  }

  /**
   * 按 Session 身份读取已创建的语音客户端会话，不会惰性插入 idle 项。
   * @param sessionId - 原 Session 身份。
   * @returns 已存在的语音客户端会话或 `undefined`。
   */
  get(sessionId: string): TSession | undefined { return this.sessions.get(sessionId) }

  /**
   * Retain the retry handle until the host confirms hangup. Local audio stops immediately.
   * @param sessionId - Skydive control session identifier.
   */
  async closeSkydiveCall(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (session?.callOwner !== 'skydive') return
    await session.stopConfirmed()
    if (this.sessions.get(sessionId) !== session || session.snapshot.phase !== 'idle' || !session.ownedBy({ skydive: true })) return
    this.sessionUnsubscribers.get(sessionId)?.()
    this.sessionUnsubscribers.delete(sessionId)
    this.sessions.delete(sessionId)
    session.dispose()
    this.notifyActivity()
  }

  /**
   * 查询当前处于非 idle 通话状态的首个 Session 身份。
   * @returns 活跃通话对应的 Session 身份；全部 idle 时返回 `undefined`。
   */
  activeSessionId(): string | undefined {
    for (const [sessionId, session] of this.sessions) {
      if (session.snapshot.phase !== 'idle') return sessionId
    }
    return undefined
  }

  /**
   * 遍历当前已托管的所有语音客户端会话。
   * @returns 当前可见的语音客户端会话迭代器。
   */
  values(): IterableIterator<TSession> { return this.sessions.values() }

  /**
   * 查询第一个已建立的 Session 身份。
   * @returns 首个已注册的 Session 身份，不存在时返回 `undefined`。
   */
  firstSessionId(): string | undefined { return this.sessions.keys().next().value }

  /**
   * 立即挂断当前全部语音通话会话，停止本地播放队列与麦克风采样（全局防社死总闸使用）。
   * @returns 所有会话挂断流程结束时完成。
   */
  async stopAllSessions(): Promise<void> {
    await Promise.allSettled([...this.sessions.values()].map(session => session.stop()))
  }

  /**
   * 按住说话（PTT）：按住立即开麦（若尚未建连则自动拨号并就绪后开麦），松手延迟 200ms 提交并保持 3 分钟静音热待命。
   * @param active - `true` 表示按住开麦，`false` 表示松手收尾待命。
   * @param sessionId - 可选目标 Session 身份；省略时取当前活跃或首个已建会话。
   * @param intent - 可选调用表面启动意图。
   * @returns 是否成功调度到目标会话的 PTT 状态切换。
   */
  async setPushToTalk(active: boolean, sessionId?: string, intent: CallLaunchIntent = {}): Promise<boolean> {
    if (this.disposed) return false
    const current = this.activeSessionId()
    const targetId = sessionId ?? current ?? this.firstSessionId()
    if (!targetId || (current && current !== targetId)) return false
    const target = this.sessionOf(targetId)
    if (current && !target.ownedBy(intent)) return false
    await target.setPushToTalk(active, intent)
    return true
  }

  /**
   * Capture a single local 16 kHz mono PCM16 utterance without opening a live voice call.
   * @param options - Optional maximum recording duration and auto-stop hook.
   * @returns Single-utterance recorder handle.
   */
  recordUtterance(options?: SingleUtteranceRecorderOptions): Promise<SingleUtteranceRecorder> {
    if (this.disposed) return Promise.reject(new Error('语音模块尚未就绪，请稍后重试~'))
    return startSingleUtteranceRecorder(options)
  }

  /**
   * Open a real-time full-streaming ASR session over `/plugins/avenlo-voice/asr-stream`.
   * Streams 40 ms 16 kHz mono PCM16 frames live while speaking and delivers real-time partial text.
   * @param options - Partial transcript callback, max duration, and optional abort signal.
   * @returns Active {@link StreamingAsrSession} handle.
   */
  startStreamingAsr(options?: StreamingAsrOptions): Promise<StreamingAsrSession> {
    if (this.disposed) return Promise.reject(new Error('语音模块尚未就绪，请稍后重试~'))
    return startStreamingAsrSession(options)
  }

  /**
   * 同步 `<5ms` 本地紧急秒停：立即清空播放缓冲、闭麦、关闭全部会话的本地 `AudioContext` 并异步归档远端关闭。
   * @param sessionId - 可选目标 Session 身份；省略时立即秒停全部会话。
   */
  panicStopLocal(sessionId?: string): void {
    if (sessionId !== undefined) {
      this.sessions.get(sessionId)?.panicStopLocal()
      return
    }
    for (const session of this.sessions.values()) {
      session.panicStopLocal()
    }
  }
}
