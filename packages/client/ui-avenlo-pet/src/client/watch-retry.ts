/** 负责桌宠客户端流断开后的限次重订阅。 */

/** 连续恢复失败的尝试间隔，单位为毫秒。 */
export const petRetryDelays = [250, 500, 1000] as const
const stableWatchMs = 5000

/** 等到下一次恢复机会。
 * @param delay 毫秒间隔。
 * @param signal 所属生命周期。
 * @returns 正常等待结束时为 true，取消时清理定时器并返回 false。
 */
export function waitForPetRetry(delay: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve(!signal.aborted)
    }
    const timer = setTimeout(finish, delay)
    signal.addEventListener('abort', finish, { once: true })
  })
}

/** 重订阅暂断的宠物流。收到首帧并度过稳定期后可重置预算。
 * @param open 用尝试所属信号打开一个新订阅。
 * @param signal 流消费的生命周期。
 * @param endedMessage 流正常结束但生命周期尚未结束时的诊断。
 * @param onDisconnect 非主动取消时通知订阅退出。参数为 true 表示正常结束。
 * @returns 原始帧组成的流。重试耗尽时传播最后一次失败。
 */
export async function* watchPetWithRetry<T>(
  open: (signal: AbortSignal) => AsyncIterable<T>, signal: AbortSignal, endedMessage: string,
  onDisconnect?: (ended: boolean) => void,
): AsyncIterable<T> {
  const cancelled = () => signal.aborted
  let retries = 0
  while (!cancelled()) {
    const attempt = new AbortController()
    const combined = AbortSignal.any([signal, attempt.signal])
    let firstFrameAt: number | undefined
    let ended = false
    let failure: unknown = new Error(endedMessage)
    try {
      for await (const frame of open(combined)) {
        if (cancelled()) return
        firstFrameAt ??= performance.now()
        yield frame
      }
      ended = true
    } catch (error) { failure = error }
    finally { attempt.abort() }
    if (cancelled()) return
    onDisconnect?.(ended)
    if (firstFrameAt !== undefined && performance.now() - firstFrameAt >= stableWatchMs) retries = 0
    const delay = petRetryDelays[retries++]
    if (delay === undefined) throw failure
    if (!await waitForPetRetry(delay, signal)) return
  }
}
