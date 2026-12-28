import WebSocket from 'ws'
import type { RawData } from 'ws'
import { aliyunSocketFailure, LiveVoiceError } from '../failure.js'
import { asPlainRecord } from '../host-utils.js'
import { parseUsageMetrics, type LiveUsageMetric } from '../protocol.js'
import { ALIYUN_TTS_SYSTEM_VOICES, QWEN_OMNI_DEFAULT_VOICE } from './voices-catalog.js'

/** 阿里云实时 WebSocket 帧的松散对象视图。 */
export type UnknownRecord = Record<string, unknown>

/** 追踪客户端发送的待认领 `response.create` 占位符。 */
export interface ClientResponseSlot {
  readonly seq: number
  id: string | undefined
  cancelled: boolean
  readonly continuation?: { readonly itemId: string; readonly taskId: string }
}

/** 遇服务器响应忙时的延迟重试定时器状态。 */
export interface PendingSpeakableRetry {
  timer?: ReturnType<typeof setTimeout>
  cancelTimer?: ReturnType<typeof setTimeout>
  waitingCancelId?: string
}

/** Omni 实时 WebSocket 瞬断重连退避时间表（最多 3 次指数退避）。 */
export const OMNI_RECONNECT_DELAYS_MS = [150, 450, 1_000] as const

/** 读取对象上类型为字符串的字段。 */
export function stringField(record: UnknownRecord, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' ? value : undefined
}

/** 将未知异常安全规整为 `Error` 实例。 */
export function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

/** 根据取消信号构造中止错误。 */
export function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('Aliyun realtime session aborted')
}

/** 将 `ws` 收到的 `RawData` 解码为 UTF-8 文本。 */
export function rawDataToString(data: RawData): string {
  if (typeof data === 'string') return data
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  return Buffer.from(data).toString('utf8')
}

/** 仅在 WebSocket 处于 OPEN 或 CONNECTING 状态时发送 1000 关闭帧。 */
export function closeSocket(socket: WebSocket): void {
  if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
    socket.close(1000, 'done')
  }
}

/** 从百炼 `session.updated` 事件核验服务端实际接受的 VAD 模式与阈值。 */
export function summarizeSessionUpdatedConfig(payload: UnknownRecord): {
  readonly vadType: string
  readonly silenceDurationMs?: number
  readonly threshold?: number
  readonly downgradedFromEc: boolean
} {
  const session = asPlainRecord(payload.session)
  const td = session === undefined ? undefined : asPlainRecord(session.turn_detection)
  const vadType = td === undefined ? 'unknown' : (stringField(td, 'type') ?? 'unknown')
  const silenceDurationMs = typeof td?.silence_duration_ms === 'number' && Number.isFinite(td.silence_duration_ms)
    ? td.silence_duration_ms
    : undefined
  const threshold = typeof td?.threshold === 'number' && Number.isFinite(td.threshold) ? td.threshold : undefined
  const downgradedFromEc = vadType !== 'unknown' && vadType !== 'semantic_vad_ec'
  return {
    vadType,
    ...(silenceDurationMs === undefined ? {} : { silenceDurationMs }),
    ...(threshold === undefined ? {} : { threshold }),
    downgradedFromEc,
  }
}

/** 从百炼错误帧荷载提取可读错误消息。 */
export function wireErrorMessage(payload: UnknownRecord): string {
  if (typeof payload.message === 'string') return payload.message
  const error = payload.error
  const nested = asPlainRecord(error)
  if (nested !== undefined && typeof nested.message === 'string') return nested.message
  if (typeof error === 'string' && error.length > 0) return error
  if (error !== undefined) {
    try {
      const serialized: unknown = JSON.stringify(error)
      return typeof serialized === 'string' ? serialized : 'Aliyun realtime error'
    } catch { return 'Aliyun realtime error' }
  }
  return 'Aliyun realtime error'
}

/** 从错误帧提取 `code`/`type`/`param` 字段。 */
export function wireErrorField(payload: UnknownRecord, key: 'code' | 'type' | 'param'): string | undefined {
  const error = asPlainRecord(payload.error)
  const nested = error === undefined ? undefined : stringField(error, key)
  if (nested !== undefined && nested.length > 0) return nested
  const top = stringField(payload, key)
  return top !== undefined && top.length > 0 ? top : undefined
}

/** 对日志中的协议错误标签脱敏并截断。 */
export function safeWireTag(value: string | undefined): string {
  if (value === undefined || value.length === 0) return 'none'
  const cleaned = value.replace(/[^A-Za-z0-9_.:-]/gu, '_').slice(0, 64)
  return cleaned.length > 0 ? cleaned : 'none'
}

/** 判断是否为已被新输入打断造成的无害取消报错。 */
export function isBenignCancelError(code: string | undefined, message: string): boolean {
  return code === 'response_cancel_not_active'
    || /cancelled by new input|response_cancel_not_active|no active response|cancellation failed/i.test(message)
}

/** 判断是否为服务端并发响应冲突报错。 */
export function isBusyResponseError(code: string | undefined, message: string): boolean {
  return code === 'conversation_already_has_active_response'
    || code === 'response_already_in_progress'
    || /already has an active response|response_already_in_progress/i.test(message)
}

/** 从工具调用参数中提取用户请求文本。 */
export function functionCallText(value: unknown): string {
  let obj = asPlainRecord(value)
  if (typeof value === 'string') {
    if (value.length === 0) return ''
    try { obj = asPlainRecord(JSON.parse(value)) } catch { return value }
    if (obj === undefined) return value
  }
  if (obj !== undefined) {
    const text = stringField(obj, 'text')
    if (text !== undefined && text.trim().length > 0) return text
    const request = stringField(obj, 'request')
    if (request !== undefined && request.trim().length > 0) return request
  }
  return typeof value === 'string' ? value : ''
}

/** 从 `response.done` 负载的 `output` 数组汇总模型口播字幕。 */
export function transcriptFromResponse(response: UnknownRecord | undefined): string | undefined {
  if (!response || !Array.isArray(response.output)) return undefined
  const parts: string[] = []
  for (const item of response.output) {
    const rec = asPlainRecord(item)
    if (rec === undefined || !Array.isArray(rec.content)) continue
    for (const content of rec.content) {
      const c = asPlainRecord(content)
      const transcript = c === undefined ? undefined : stringField(c, 'transcript')
      if (transcript !== undefined && transcript.trim().length > 0) parts.push(transcript.trim())
    }
  }
  return parts.length > 0 ? parts.join('\n') : undefined
}

/** 从 `response.done` 负载解析 Token 与音频用量指标。 */
export function usageFromResponse(response: UnknownRecord | undefined): LiveUsageMetric[] {
  const usage = asPlainRecord(response?.usage)
  return usage === undefined ? [] : parseUsageMetrics({ usage })
}

/** 返回用于归并字幕增量的响应/条目键。 */
export function transcriptKey(payload: UnknownRecord): string {
  return stringField(payload, 'response_id') ?? stringField(payload, 'item_id') ?? ''
}

/** 判断 WebSocket 关闭码是否属于不可通过重连自愈的策略或认证致命关闭。 */
export function isFatalRealtimeCloseCode(code: number): boolean {
  return code === 1008 || (code >= 4000 && code <= 4099)
}

/** 判断握手或会话错误是否属于永久性认证/配置失败。 */
export function isFatalRealtimeError(error: Error): boolean {
  return error instanceof LiveVoiceError
    && (error.kind === 'auth' || error.status === 401 || error.status === 403 || error.code === 'API_KEY_INVALID')
}

const OMNI_RECONNECT_STABLE_MS = 10_000

/** 管理 Omni 实时 WebSocket 瞬断后的有界指数退避重连状态、等待者与定时器生命周期。 */
export class AliyunReconnectScheduler {
  phase: 'idle' | 'scheduled' | 'connecting' = 'idle'
  attempt = 0
  lastCloseCode: number | undefined
  private connectedAt: number | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private waiter: { readonly promise: Promise<void>; readonly resolve: () => void } | undefined

  /** 判断当前异常断连是否符合有限次数退避重连条件。 */
  canSchedule(sessionStarted: boolean, closed: boolean, aborted: boolean, code: number): boolean {
    if (this.connectedAt !== undefined && Date.now() - this.connectedAt >= OMNI_RECONNECT_STABLE_MS) {
      this.attempt = 0
    }
    return sessionStarted
      && !closed
      && !aborted
      && !isFatalRealtimeCloseCode(code)
      && this.attempt < OMNI_RECONNECT_DELAYS_MS.length
  }

  /** 若当前正在调度或执行重连，则挂起调用方直到新连接就绪或重连彻底中止。 */
  waitIfActive(): Promise<void> {
    return this.waiter?.promise ?? Promise.resolve()
  }

  /** 重连完成或通话终止时释放等待者与定时器资源。 */
  clear(): void {
    this.phase = 'idle'
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    const pending = this.waiter
    if (pending !== undefined) {
      this.waiter = undefined
      pending.resolve()
    }
  }

  /** 重连并重放 `session.update` 成功后记录稳定起点并释放等待者（稳定满 10s 后才重置重试预算）。 */
  markConnected(): void {
    this.connectedAt = Date.now()
    this.clear()
  }

  /** 安排下一次退避重连，若重连失败且非致命且未耗尽配额则继续递增退避。 */
  schedule(
    fallbackReason: string,
    isTerminated: () => boolean,
    prepareRetry: () => void,
    openSocket: () => Promise<void>,
    readLastSocketError: () => string | undefined,
    onExhausted: (reason: string) => void,
  ): void {
    if (isTerminated()) return
    prepareRetry()
    if (this.waiter === undefined) {
      let resolveWaiter!: () => void
      const promise = new Promise<void>((resolve) => { resolveWaiter = resolve })
      this.waiter = { promise, resolve: resolveWaiter }
    }
    this.phase = 'scheduled'
    const delayMs = OMNI_RECONNECT_DELAYS_MS[this.attempt] ?? OMNI_RECONNECT_DELAYS_MS[OMNI_RECONNECT_DELAYS_MS.length - 1]
    this.attempt += 1
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      if (isTerminated()) { this.clear(); return }
      this.phase = 'connecting'
      void openSocket().catch((error: unknown) => {
        if (isTerminated()) { this.clear(); return }
        const err = asError(error)
        const fatal = isFatalRealtimeError(err) || (this.lastCloseCode !== undefined && isFatalRealtimeCloseCode(this.lastCloseCode))
        const detail = readLastSocketError() ?? (err.message || fallbackReason)
        if (fatal || this.attempt >= OMNI_RECONNECT_DELAYS_MS.length) {
          this.clear()
          onExhausted(detail)
          return
        }
        this.schedule(detail, isTerminated, prepareRetry, openSocket, readLastSocketError, onExhausted)
      })
    }, delayMs)
  }
}

/** 建立单次阿里云实时 WebSocket 连接并在超时、握手失败或关闭时回调结算状态。 */
export async function openAliyunRealtimeSocket(params: {
  readonly url: string
  readonly headers: Record<string, string>
  readonly connectTimeoutMs: number
  readonly onSocketCreated: (socket: WebSocket) => void
  readonly onSettleChanged: (settle: ((error?: Error) => void) | undefined) => void
  readonly onOpened: () => void
  readonly onMessage: (data: RawData) => void
  readonly onSocketError: (message: string) => void
  readonly onClosed: (socket: WebSocket, code: number, settledBeforeClose: boolean) => void
}): Promise<void> {
  const socket = new WebSocket(params.url, { headers: params.headers })
  params.onSocketCreated(socket)

  await new Promise<void>((resolve, reject) => {
    let settled = false
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      params.onSettleChanged(undefined)
      if (error) reject(error)
      else resolve()
    }
    const timeout = setTimeout(() => {
      finish(new LiveVoiceError('network', 504, 'Aliyun realtime connection timed out.'))
      closeSocket(socket)
    }, params.connectTimeoutMs)
    params.onSettleChanged(finish)

    socket.on('open', () => { params.onOpened() })
    socket.on('message', (data) => { params.onMessage(data) })
    socket.on('error', (error) => {
      const failure = aliyunSocketFailure(
        error,
        'Aliyun realtime connection failed.',
        'Aliyun rejected the realtime WebSocket handshake.',
      )
      params.onSocketError(failure.message)
      finish(failure)
    })
    socket.on('close', (code) => {
      params.onClosed(socket, code, !settled)
      if (!settled) finish(new Error(`Aliyun realtime session closed (${code})`))
    })
  })
}

const MAX_RECONNECT_AUDIO_BYTES = 96_000

/** Bounded PCM16 ring buffer holding audio chunks captured while the realtime socket reconnects. */
export class AliyunReconnectAudioBuffer {
  readonly #chunks: (Buffer | undefined)[] = []
  #head = 0
  #bytes = 0

  get length(): number { return this.#chunks.length - this.#head }

  enqueue(pcm16: Buffer): void {
    const copy = Buffer.from(pcm16)
    this.#chunks.push(copy)
    this.#bytes += copy.length
    while (this.#bytes > MAX_RECONNECT_AUDIO_BYTES && this.#chunks.length - this.#head > 1) {
      const dropped = this.#chunks[this.#head]
      this.#chunks[this.#head] = undefined
      this.#head += 1
      if (dropped !== undefined) this.#bytes -= dropped.length
    }
    if (this.#head >= 32 && this.#head * 2 >= this.#chunks.length) {
      this.#chunks.splice(0, this.#head)
      this.#head = 0
    }
  }

  drain(): Buffer[] {
    const out: Buffer[] = []
    for (let i = this.#head; i < this.#chunks.length; i += 1) {
      const chunk = this.#chunks[i]
      if (chunk !== undefined) out.push(chunk)
    }
    this.clear()
    return out
  }

  clear(): void {
    this.#chunks.length = 0
    this.#head = 0
    this.#bytes = 0
  }
}

/** Resolve the effective Qwen-Omni voice name, mapping TTS-only/CosyVoice names to the Omni default. */
export function resolveEffectiveAliyunVoice(
  configuredVoiceId: string | undefined,
  requestedVoice: string,
  transcriptionOnly = false,
): string {
  const configured = configuredVoiceId?.trim()
  if (configured) return configured
  const requested = requestedVoice.trim()
  if (
    !transcriptionOnly
    && ((ALIYUN_TTS_SYSTEM_VOICES as readonly string[]).includes(requested) || requested.startsWith('cosyvoice-'))
  ) {
    return QWEN_OMNI_DEFAULT_VOICE
  }
  return requested
}

const INPUT_CLEAR_DEADLINE_MS = 1_200

/** Parse one incoming Aliyun realtime WebSocket text/binary frame into a typed event envelope. */
export function parseAliyunWireEvent(data: RawData): { readonly type: string; readonly payload: UnknownRecord } | undefined {
  let payload: unknown
  try {
    payload = JSON.parse(rawDataToString(data))
  } catch {
    return undefined
  }
  const rec = asPlainRecord(payload)
  if (rec === undefined || typeof rec.type !== 'string') return undefined
  return { type: rec.type, payload: rec }
}

/** Tracks pending Skydive `input_audio_buffer.clear` acknowledgements with a bounded safety deadline. */
export class AliyunInputAudioClearBarrier {
  #pending = 0
  #deadline: ReturnType<typeof setTimeout> | undefined

  get active(): boolean {
    return this.#pending > 0
  }

  begin(canArm: () => boolean): void {
    this.#pending += 1
    this.#armDeadline(canArm)
  }

  rollback(): void {
    if (this.#pending > 0) this.#pending -= 1
    if (this.#pending === 0) this.reset()
  }

  rearmIfActive(canArm: () => boolean): void {
    if (this.#pending > 0 && canArm()) this.#armDeadline(canArm)
  }

  shouldDropEvent(type: string): boolean {
    if (this.#pending <= 0) return false
    if (type === 'input_audio_buffer.cleared') {
      if (--this.#pending === 0) this.reset()
      return true
    }
    return type.startsWith('input_audio_buffer.speech_')
      || type.startsWith('conversation.item.input_audio_transcription.')
  }

  reset(): void {
    clearTimeout(this.#deadline)
    this.#deadline = undefined
    this.#pending = 0
  }

  #armDeadline(canArm: () => boolean): void {
    clearTimeout(this.#deadline)
    this.#deadline = setTimeout(() => {
      if (this.#pending > 0 && canArm()) this.reset()
    }, INPUT_CLEAR_DEADLINE_MS)
    this.#deadline.unref()
  }
}
