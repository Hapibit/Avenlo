import {
  addWorkletModule,
  buildPcm16WorkletSource,
  linkAbortSignal,
  logAudioFallback,
  stopMediaStream,
} from './audio-utils.js'
import { LiveCallError } from './api.js'
import { captureMicrophone } from './microphone.js'

const SOCKET_OPEN_TIMEOUT_MS = 15_000

/** AudioWorklet 采集处理器注册名称。 */
export const CAPTURE_PROCESSOR = 'avenlo-voice-capture'
/** 内联 16 kHz PCM16 采集 AudioWorklet 脚本源码。 */
export const CAPTURE_WORKLET_SOURCE = buildPcm16WorkletSource(CAPTURE_PROCESSOR)

/** 与信令拨号并发预热后的麦克风采集和 AudioWorklet 就绪句柄。 */
export interface PreparedCapture {
  readonly workletReady: Promise<boolean>
  consumeStream(): Promise<MediaStream | undefined>
  dispose(): void
}

/**
 * 与 `startLiveCall()` 并发启动麦克风采集与 AudioWorklet 模块注册，缩短普通通话建连耗时。
 * 在无浏览器媒体设备接口的单元测试环境下安全返回 `undefined`。
 * @param context - 当前通话关联的播放与采集 AudioContext。
 * @param signal - 当前拨号取消信号。
 * @returns 可由 `createAliyunPeer` 消费的预热句柄，或在无媒体设备能力时返回 `undefined`。
 */
/** 判断给定运行时对象上是否存在指定名称的函数方法（兼容 JSDOM / Node 测试环境缺失的 WebAPI）。 */
function hasCallableProperty(target: object, key: string): boolean {
  return typeof Reflect.get(target, key) === 'function'
}

export function prepareAliyunCapture(
  context: AudioContext,
  signal: AbortSignal,
): PreparedCapture | undefined {
  if (signal.aborted) return undefined
  if (typeof navigator === 'undefined') return undefined
  const devices: unknown = Reflect.get(navigator, 'mediaDevices')
  if (typeof devices !== 'object' || devices === null || !hasCallableProperty(devices, 'getUserMedia')) {
    return undefined
  }
  const worklet: unknown = Reflect.get(context, 'audioWorklet')
  const workletReady = typeof worklet === 'object' && worklet !== null && hasCallableProperty(worklet, 'addModule')
    ? addWorkletModule(context, CAPTURE_WORKLET_SOURCE)
      .then(() => true)
      .catch((error: unknown) => {
        logAudioFallback('worklet prewarm degraded', error)
        return false
      })
    : Promise.resolve(false)
  let disposed = false
  let consumed = false
  const streamTask = captureMicrophone(signal).then((stream) => {
    if (disposed || signal.aborted) {
      stopMediaStream(stream)
      return undefined
    }
    return stream
  })
  // Prevent unhandled rejection while startLiveCall runs concurrently; consumeStream rethrows on active dial.
  void streamTask.catch((error: unknown) => {
    if (disposed || signal.aborted) return
    logAudioFallback('microphone prewarm failed', error)
  })
  return {
    workletReady,
    consumeStream() {
      if (consumed || disposed) return Promise.resolve(undefined)
      consumed = true
      return streamTask
    },
    dispose() {
      if (disposed) return
      disposed = true
      if (consumed) return
      consumed = true
      void streamTask.then((stream) => { stopMediaStream(stream) }, () => undefined)
    },
  }
}

/** 向上限有界集合插入字符串并在超限时淘汰最早元素。 */
export function addBoundedSet(set: Set<string>, value: string | undefined, limit: number): void {
  if (value === undefined || value.length === 0) return
  set.add(value)
  while (set.size > limit) {
    const oldest = set.values().next().value
    if (oldest === undefined) break
    set.delete(oldest)
  }
}

/** 将异步操作与外部中止信号竞速，信号触发后立即拒绝等待。 */
export function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('Live voice start was cancelled'))
  return new Promise((resolve, reject) => {
    const detach = linkAbortSignal(signal, () => {
      reject(new Error('Live voice start was cancelled'))
    })
    promise.then(
      (value) => { detach(); resolve(value) },
      (error: unknown) => {
        detach()
        if (error instanceof Error) {
          reject(error)
        } else if (typeof error === 'object' && error !== null && 'name' in error && typeof error.name === 'string') {
          const message = 'message' in error && typeof error.message === 'string' ? error.message : error.name
          const wrapped = new Error(message, { cause: error })
          wrapped.name = error.name
          reject(wrapped)
        } else {
          reject(new Error(String(error)))
        }
      },
    )
  })
}

/** 等待 WebSocket 完成握手或因超时、断开、外部取消拒绝。 */
export function waitForSocketOpen(socket: WebSocket, signal?: AbortSignal): Promise<void> {
  if (socket.readyState === WebSocket.OPEN) return Promise.resolve()
  if (socket.readyState === WebSocket.CLOSED) {
    return Promise.reject(new LiveCallError('Live voice audio channel closed.', 'network'))
  }
  return new Promise((resolve, reject) => {
    let detachAbort: () => void = () => {}
    const finish = (error?: Error): void => {
      window.clearTimeout(timer)
      socket.removeEventListener('open', onOpen)
      socket.removeEventListener('error', onError)
      socket.removeEventListener('close', onClose)
      detachAbort()
      if (error) reject(error)
      else resolve()
    }
    const timer = window.setTimeout(() => {
      finish(new LiveCallError('Live voice audio connection timed out.', 'network'))
    }, SOCKET_OPEN_TIMEOUT_MS)
    const onOpen = (): void => { finish() }
    const onError = (): void => { finish(new LiveCallError('Live voice audio connection failed.', 'network')) }
    const onClose = (): void => { finish(new LiveCallError('Live voice audio channel closed.', 'network')) }
    socket.addEventListener('open', onOpen)
    socket.addEventListener('error', onError)
    socket.addEventListener('close', onClose)
    detachAbort = linkAbortSignal(signal, () => { finish(new Error('Live voice start was cancelled')) })
  })
}

/** 若取消信号已触发，则立即抛出统一的启动取消异常。 */
export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('Live voice start was cancelled')
}
