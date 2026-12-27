import { randomUUID } from 'node:crypto'
import WebSocket from 'ws'
import type { RawData } from 'ws'
import { ASR_RECONNECT_DELAYS_MS, AsrReconnectBudget } from '../asr-reconnect-policy.js'
import { aliyunProviderFailure, aliyunSocketFailure } from '../failure.js'
import { aliyunWorkspaceHeaders } from './config.js'
import { ALIYUN_WORKSPACE_HOST_RE } from './protocol.js'

export { ASR_RECONNECT_DELAYS_MS }

/** 阿里云音频推理 socket 的最小接口；正式运行由 ws 的 WebSocket 满足，测试可注入替身。 */
export interface VoiceSocket {
  readonly readyState?: number
  on(event: 'open' | 'close', listener: () => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  on(event: 'message', listener: (data: RawData, isBinary: boolean) => void): unknown
  off?(event: 'error', listener: (error: Error) => void): unknown
  send(data: string | Buffer): void
  close(): void
  terminate?(): void
}
export interface SocketOptions {
  apiKey: string
  baseUrl: string
  workspaceId?: string
  onReady?: () => void
  onFinished?: () => void
  onError: (error: Error) => void
  socketFactory?: (url: string, headers: Record<string, string>) => VoiceSocket
}
/** 将已配置的服务地址用于独立音频推理接口。 */
export function inferenceUrl(baseUrl: string): string {
  const url = new URL(baseUrl)
  const sharedHost = /^dashscope(?:-intl)?\.aliyuncs\.com$/u.test(url.hostname)
  const workspaceHost = ALIYUN_WORKSPACE_HOST_RE.test(url.hostname)
  const validHost = sharedHost || workspaceHost
  const realtime = url.pathname === '/api-ws/v1/realtime'
  const params = [...url.searchParams.entries()]
  const validQuery = params.length === 0
    || (realtime && params.length === 1 && params[0]?.[0] === 'model' && Boolean(params[0]?.[1].trim()))
  if (!validHost || url.username || url.password || url.port || url.hash || !['/', '/api-ws/v1/inference', '/api-ws/v1/realtime'].includes(url.pathname) || !['https:', 'wss:'].includes(url.protocol) || !validQuery) throw new Error('Invalid Aliyun inference endpoint')
  if (url.protocol === 'https:') url.protocol = 'wss:'
  url.pathname = '/api-ws/v1/inference'; url.search = ''; url.hash = ''
  return url.toString()
}
export function createSocket(options: SocketOptions): VoiceSocket {
  const url = inferenceUrl(options.baseUrl)
  const headers = { Authorization: `Bearer ${options.apiKey}`, ...aliyunWorkspaceHeaders(options.workspaceId) }
  return options.socketFactory ? options.socketFactory(url, headers) : new WebSocket(url, { headers })
}
export function command(id: string, action: string, payload: object): string {
  return JSON.stringify({ header: { action, task_id: id, streaming: 'duplex' }, payload })
}
interface InferenceEvent {
  header?: { task_id?: string; event?: string; error_code?: string; error_message?: string }
  payload?: {
    output?: {
      sentence?: { heartbeat?: boolean; sentence_end?: boolean; sentence_begin?: boolean; sentence_id?: number; text?: string }
    }
  }
}
export function parseEvent(data: RawData): InferenceEvent {
  const bytes = Buffer.isBuffer(data) ? data : Buffer.concat(Array.isArray(data) ? data : [Buffer.from(data)])
  const event: unknown = JSON.parse(bytes.toString('utf8'))
  if (typeof event !== 'object' || event === null || Array.isArray(event)) throw new Error('Invalid Aliyun inference frame')
  return event
}
const WS_CONNECTING_STATE = 0
const WS_CLOSED_STATE = 3
const ALIYUN_SOCKET_CLOSE_TIMEOUT_MESSAGE = 'Aliyun socket close timed out'

/** 阿里云推理 WebSocket 在超时未完成握手关闭、执行强杀后抛出的错误。 */
export class AliyunSocketCloseTimeoutError extends Error {
  constructor() {
    super(ALIYUN_SOCKET_CLOSE_TIMEOUT_MESSAGE)
    this.name = 'AliyunSocketCloseTimeoutError'
  }
}

/**
 * 判断异常是否为阿里云推理连接关闭超时（已触发强杀兜底）。
 * @param error - 待检测的异常对象。
 * @returns 是否属于关闭超时异常。
 */
export function isAliyunSocketCloseTimeoutError(error: unknown): boolean {
  return error instanceof AliyunSocketCloseTimeoutError
    || (error instanceof Error && error.message === ALIYUN_SOCKET_CLOSE_TIMEOUT_MESSAGE)
}

function terminateSocketBestEffort(socket: VoiceSocket, scope: string): void {
  try {
    socket.terminate?.()
  } catch (error) {
    if (error instanceof TypeError || error instanceof ReferenceError) {
      console.warn(`[avenlo-voice] ${scope}:`, error)
    }
  }
}

/** 跟踪一次关闭，只有收到 close 才视为关闭完成；超时强杀半开连接。 */
export function trackClose(socket: VoiceSocket): () => Promise<void> {
  let closed = false
  let started = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let absorber: ((error: Error) => void) | undefined
  const { promise, resolve: resolveClose, reject: rejectClose } = Promise.withResolvers<void>()
  void promise.catch(() => { console.warn('[avenlo-voice] inference socket close remains unconfirmed') })
  const ensureErrorAbsorber = (): void => {
    if (absorber !== undefined) return
    const ignoreLateError = (): void => { /* Late socket error after forced close or teardown. */ }
    absorber = ignoreLateError
    socket.on('error', ignoreLateError)
  }
  socket.on('close', () => {
    closed = true
    clearTimeout(timer)
    timer = undefined
    if (absorber !== undefined) {
      socket.off?.('error', absorber)
      absorber = undefined
    }
    resolveClose()
  })
  return () => {
    if (!started && !closed) {
      if (socket.readyState === WS_CLOSED_STATE) {
        closed = true
        resolveClose()
        return promise
      }
      started = true
      timer = setTimeout(() => {
        timer = undefined
        ensureErrorAbsorber()
        terminateSocketBestEffort(socket, 'half-open inference socket terminate failed')
        rejectClose(new AliyunSocketCloseTimeoutError())
      }, 2_500)
      try {
        if (socket.readyState === WS_CONNECTING_STATE) {
          ensureErrorAbsorber()
          if (socket.terminate !== undefined) {
            socket.terminate()
          } else {
            socket.close()
          }
        } else {
          socket.close()
        }
      } catch {
        ensureErrorAbsorber()
        terminateSocketBestEffort(socket, 'inference socket fallback terminate failed')
        clearTimeout(timer)
        timer = undefined
        rejectClose(new Error('Aliyun socket close failed'))
      }
    }
    return promise
  }
}

/** 阿里云流式 ASR 任务事件回调与连接选项。 */
export interface AliyunAsrEvents extends SocketOptions {
  onFinal: (text: string, segmentId: string) => void
  onPartial?: (text: string, segmentId: string) => void
  onSpeechStart?: (segmentId: string) => void
  onSpeechProgress?: (segmentId: string) => void
  /** 首次就绪后非预期中断时的自动重连退避毫秒序列（未设置时保持单次连接语义）。 */
  reconnectDelaysMs?: readonly number[]
  /** 单次自动重连成功恢复 `task-started` 时的回调（attempt 从 1 开始）。 */
  onReconnected?: (attempt: number) => void
}

export type AsrOptions = AliyunAsrEvents

/**
 * 建立流式识别任务。输入为 16 kHz 单声道 PCM16；须等 onReady 后发送。
 * 配置 `reconnectDelaysMs` 时，首次就绪后的非预期中断会按带抖动退避序列自动重连，
 * 对致命认证错误立即失败，并在连接稳定满 10 秒后才重置重试预算。
 * @param options - 识别连接参数、事件回调与可选自动重连退避配置。
 * @returns 支持推入 PCM16、结束识别与物理关闭的控制器。
 */
export function createAliyunAsr(options: AsrOptions) {
  const delays = options.reconnectDelaysMs ?? []
  let closed = false
  let closing = false
  let finishing = false
  let everReady = false
  let currentReady = false
  const reconnectBudget = new AsrReconnectBudget()
  let currentSocket: VoiceSocket | undefined
  let currentTaskId = ''
  let closeCurrent: (() => Promise<void>) | undefined
  let startupTimer: ReturnType<typeof setTimeout> | undefined
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  const retiringCloses = new Set<Promise<void>>()

  const clearTimers = (): void => {
    clearTimeout(startupTimer)
    clearTimeout(reconnectTimer)
    startupTimer = undefined
    reconnectTimer = undefined
  }

  const retireCurrentSocket = (): void => {
    const closeFn = closeCurrent
    closeCurrent = undefined
    currentSocket = undefined
    currentReady = false
    if (closeFn !== undefined) {
      const pending = closeFn().catch((error: unknown) => {
        if (error instanceof TypeError || error instanceof ReferenceError) {
          console.warn('[avenlo-voice] retiring ASR socket cleanup failed:', error)
        }
      })
      retiringCloses.add(pending)
      void pending.finally(() => { retiringCloses.delete(pending) })
    }
  }

  const terminalFail = (error: Error): void => {
    if (closed || closing) return
    closing = true
    closed = true
    reconnectBudget.reset()
    clearTimers()
    retireCurrentSocket()
    options.onError(error)
  }

  const scheduleReconnectOrFail = (error: Error): void => {
    if (closed || closing) return
    clearTimeout(startupTimer)
    startupTimer = undefined
    if (!everReady || finishing) {
      terminalFail(error)
      return
    }
    const next = reconnectBudget.nextRetry(error, delays)
    if (next === undefined) {
      terminalFail(error)
      return
    }
    retireCurrentSocket()
    clearTimeout(reconnectTimer)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined
      if (closed || closing || finishing) return
      try {
        openTask()
      } catch (openErr) {
        scheduleReconnectOrFail(openErr instanceof Error ? openErr : new Error(String(openErr)))
      }
    }, next.delayMs)
    reconnectTimer.unref()
  }

  const openTask = (): void => {
    const socket = createSocket(options)
    const closeSocket = trackClose(socket)
    const id = randomUUID()
    const seen = new Set<number>()
    const started = new Map<number, string>()
    let taskActive = true
    currentSocket = socket
    currentTaskId = id
    closeCurrent = closeSocket
    currentReady = false
    clearTimeout(startupTimer)
    startupTimer = setTimeout(() => {
      if (!taskActive) return
      taskActive = false
      scheduleReconnectOrFail(new Error('Aliyun ASR startup timed out'))
    }, 10000)

    socket.on('open', () => {
      if (!taskActive || closed || closing || currentSocket !== socket) return
      try {
        socket.send(command(id, 'run-task', {
          task_group: 'audio',
          task: 'asr',
          function: 'recognition',
          model: 'qwen-audio-3.1-asr-flash-streaming',
          parameters: {
            format: 'pcm',
            sample_rate: 16000,
            semantic_punctuation_enabled: true,
            max_sentence_silence: 700,
          },
          input: {},
        }))
      } catch (error) {
        taskActive = false
        scheduleReconnectOrFail(error instanceof Error ? error : new Error('Aliyun ASR start failed', { cause: error }))
      }
    })
    socket.on('message', (data, binary) => {
      if (!taskActive || closed || closing || currentSocket !== socket || binary) return
      try {
        const event = parseEvent(data)
        if (event.header?.task_id !== id) return
        if (event.header.event === 'task-started' && !currentReady) {
          currentReady = true
          clearTimeout(startupTimer)
          startupTimer = undefined
          reconnectBudget.markReady()
          if (!everReady) {
            everReady = true
            options.onReady?.()
          } else {
            const attempt = reconnectBudget.attempt
            console.warn(`[avenlo-voice] trace mode=asr stage=asr_reconnected attempt=${attempt} ts=${Date.now()}`)
            options.onReconnected?.(attempt)
          }
        }
        if (event.header.event === 'result-generated') {
          const s = event.payload?.output?.sentence
          const sentenceId = s?.sentence_id
          if (s === undefined || s.heartbeat || typeof sentenceId !== 'number'
            || !Number.isInteger(sentenceId) || sentenceId < 1 || seen.has(sentenceId)) return
          const segmentId = `${id}:${sentenceId}`
          const partial = s.sentence_end !== true && typeof s.text === 'string' ? s.text.trim() : ''
          if ((s.sentence_begin === true || partial.length > 0) && !started.has(sentenceId)) {
            started.set(sentenceId, '')
            options.onSpeechStart?.(segmentId)
          }
          if (partial.length > 0 && partial !== started.get(sentenceId)) {
            started.set(sentenceId, partial)
            options.onSpeechProgress?.(segmentId)
            options.onPartial?.(partial, segmentId)
          }
          if (s.sentence_end === true && typeof s.text === 'string') {
            started.delete(sentenceId)
            seen.add(sentenceId)
            options.onFinal(s.text, segmentId)
          }
        }
        if (event.header.event === 'task-failed') {
          taskActive = false
          scheduleReconnectOrFail(aliyunProviderFailure(event.header.error_code, undefined, 'Aliyun ASR task failed'))
        }
        if (event.header.event === 'task-finished') {
          taskActive = false
          if (finishing || delays.length === 0) {
            closing = true
            closed = true
            clearTimers()
            retireCurrentSocket()
            options.onFinished?.()
          } else {
            scheduleReconnectOrFail(new Error('Aliyun ASR task finished unexpectedly'))
          }
        }
      } catch {
        taskActive = false
        scheduleReconnectOrFail(new Error('Invalid Aliyun ASR event'))
      }
    })
    socket.on('error', (error) => {
      if (!taskActive || currentSocket !== socket) return
      taskActive = false
      scheduleReconnectOrFail(aliyunSocketFailure(error, 'Aliyun ASR connection failed'))
    })
    socket.on('close', () => {
      if (!taskActive || currentSocket !== socket) return
      taskActive = false
      scheduleReconnectOrFail(new Error('Aliyun ASR connection closed before completion'))
    })
  }

  openTask()

  return {
    appendPcm(data: Buffer) {
      if (closed || closing || finishing) throw new Error('ASR is not accepting audio')
      if (!everReady || !currentReady || currentSocket === undefined) return
      currentSocket.send(data)
    },
    finish() {
      if (closed || closing || !currentReady || finishing || currentSocket === undefined) {
        throw new Error('ASR is not accepting finish')
      }
      finishing = true
      clearTimeout(startupTimer)
      startupTimer = setTimeout(() => { terminalFail(new Error('Aliyun ASR finish timed out')) }, 10000)
      currentSocket.send(command(currentTaskId, 'finish-task', { input: {} }))
    },
    close() {
      closing = true
      closed = true
      currentReady = false
      reconnectBudget.reset()
      clearTimers()
      const activeClose = closeCurrent
      closeCurrent = undefined
      currentSocket = undefined
      const pending = activeClose === undefined ? [] : [activeClose()]
      return Promise.all([...pending, ...retiringCloses]).then(() => undefined)
    },
  }
}
