import { pickDefined } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { logAudioFallback } from './audio-utils.js'
import { LiveCallError } from './api.js'
import { isLiveFailureKind, type LiveClientErrorCode, type LiveFailureKind } from '../kinds.js'
import { DEFAULT_LIVE_VOICE, resolveLiveVoice, type LiveVoice } from '../voices.js'

const VOICE_KEY = 'avenlo-voice.voice'
const LEGACY_VOICE_KEY = 'dsh-livevoice.voice'

type StopEntry = {
  action: () => Promise<void>
  state: 'pending' | 'unknown'
  pending: Promise<void> | undefined
}

/** 与同一语音拥有者关联的停止确认状态；unknown 不能用于推断远端已停。 */
export class LiveVoiceStopFence {
  private readonly entries = new Map<object, StopEntry>()
  private readonly listeners = new Set<() => void>()

  /** @param listener 停止确认状态改变时调用。 @returns 解除监听函数。 */
  subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  private notify(): void { for (const listener of this.listeners) listener() }

  /** 当前停止是否仍需确认。 */
  get state(): 'clear' | 'pending' | 'unknown' {
    if ([...this.entries.values()].some(entry => entry.state === 'unknown')) return 'unknown'
    return this.entries.size === 0 ? 'clear' : 'pending'
  }

  /** @param owner 原语音会话。 @param action 可重试的关闭对账操作（不立即执行）。 */
  markUnknown(owner: object, action: () => Promise<void>): void {
    this.entries.set(owner, { action, state: 'unknown', pending: undefined })
    this.notify()
  }

  /** @param owner 原语音会话。 @param action 可重试的原关闭操作。 @returns 同一停止尝试。 */
  track(owner: object, action: () => Promise<void>): Promise<void> {
    const entry: StopEntry = this.entries.get(owner) ?? { action, state: 'pending', pending: undefined }
    if (entry.pending !== undefined) return entry.pending
    entry.action = action
    entry.state = 'pending'
    this.entries.set(owner, entry)
    this.notify()
    const operation = Promise.resolve().then(action)
    const tracked = operation.then(() => {
      if (this.entries.get(owner) === entry && entry.pending === tracked) { this.entries.delete(owner); this.notify() }
    }, (error: unknown) => {
      if (this.entries.get(owner) === entry && entry.pending === tracked) { entry.state = 'unknown'; entry.pending = undefined; this.notify() }
      throw error
    })
    entry.pending = tracked
    return tracked
  }

  /** @param target 受同一拥有者管理的语音会话。 @returns 确认关闭后的完成信号。 */
  stop(target: { stopConfirmed?(): Promise<void> }): Promise<void> {
    if (target.stopConfirmed === undefined) return Promise.reject(new Error('voice stop confirmation unavailable'))
    return target.stopConfirmed()
  }

  /** @returns 对未确认的原操作重试，或等待同一在途操作。 */
  retry(): Promise<void> {
    return Promise.all([...this.entries].map(([owner, entry]) => this.track(owner, entry.action))).then(() => undefined)
  }
}

/** 将 `/live/status` 请求抛出的网络、超时或 5xx 异常归纳为可诊断的失败类别与文案（不误判为 auth 未配置）。 */
export function statusFetchFailure(error: unknown): {
  readonly message: string
  readonly kind: LiveFailureKind
  readonly code?: LiveClientErrorCode
} {
  const detail = error instanceof Error && error.message.trim().length > 0
    ? error.message
    : 'Unable to reach local voice service.'
  if (error instanceof LiveCallError) {
    const kind = error.kind !== 'unknown' ? error.kind : 'network'
    return { message: detail, kind, ...pickDefined({ code: error.code }) }
  }
  return { message: detail, kind: 'network' }
}

/** 提取结构化异常上的有效语音失败分类。 */
export function liveFailureKind(error: unknown): LiveFailureKind {
  if (typeof error !== 'object' || error === null || !('kind' in error)) return 'unknown'
  const kind = error.kind
  return typeof kind === 'string' && isLiveFailureKind(kind) ? kind : 'unknown'
}

/** 从浏览器存储读取并迁移上次选中的实时语音音色。 */
export function loadVoice(): LiveVoice {
  try {
    const current = window.localStorage.getItem(VOICE_KEY)
    if (current !== null && current.trim().length > 0) {
      return resolveLiveVoice(current)
    }
    const legacy = window.localStorage.getItem(LEGACY_VOICE_KEY)
    if (legacy !== null) {
      const migrated = resolveLiveVoice(legacy)
      try {
        window.localStorage.setItem(VOICE_KEY, migrated)
        window.localStorage.removeItem(LEGACY_VOICE_KEY)
      } catch (error) {
        // Ignore storage write refusal; return the migrated value anyway.
        logAudioFallback('voice preference migration write fallback', error)
      }
      return migrated
    }
    return DEFAULT_LIVE_VOICE
  } catch (error) {
    logAudioFallback('loadVoice storage read fallback', error)
    return DEFAULT_LIVE_VOICE
  }
}

/** 将用户当前选择的实时语音音色持久化到 `localStorage`。 */
export function saveVoice(voice: LiveVoice): void {
  try {
    window.localStorage.setItem(VOICE_KEY, voice)
  } catch (error) {
    // Private mode can refuse localStorage.
    logAudioFallback('saveVoice storage write fallback', error)
  }
}
