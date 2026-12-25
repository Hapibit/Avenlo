/** `CompanionUiRemote` 抽取出的纯流式与校验辅助函数（不绕过调用方拥有者鉴权）。 */
import type { CompanionAmbientNow } from './types.ts'

/**
 * 等待修订号推进或取消信号触发。
 * @param observers - 订阅回调集合。
 * @param readRevision - 读取当前修订号。
 * @param version - 调用方已观测到的修订号。
 * @param signal - 组合取消信号。
 * @returns 修订号推进时 resolve，取消时 reject。
 */
export function waitForObserverChange(
  observers: Set<() => void>,
  readRevision: () => number,
  version: number,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted()
  if (version !== readRevision()) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const cleanup = () => { observers.delete(changed); signal.removeEventListener('abort', aborted) }
    const changed = () => { cleanup(); resolve() }
    const aborted = () => {
      cleanup()
      const reason: unknown = signal.reason
      reject(reason instanceof Error ? reason : new DOMException('Companion update was cancelled', 'AbortError'))
    }
    observers.add(changed); signal.addEventListener('abort', aborted, { once: true })
    if (signal.aborted) aborted(); else if (version !== readRevision()) changed()
  })
}

/**
 * 推送搭子快层模拟日常状态并在修订号变更或每 60 秒时段跨界检查时去重输出。
 * @param input - 状态读取、修订号等待、取消信号与调试错误回调。
 * @returns 去重后的模拟此刻日常状态异步流。
 */
export async function* streamAmbientChanges(input: {
  readonly signal: AbortSignal
  readonly readCurrent: () => CompanionAmbientNow
  readonly readRevision: () => number
  readonly waitForChange: (version: number, raceSignal: AbortSignal) => Promise<void>
  readonly onStepError: (error: unknown) => void
}): AsyncIterable<CompanionAmbientNow> {
  const { signal: combined, readCurrent, readRevision, waitForChange, onStepError } = input
  let previousKey: string | undefined
  while (!combined.aborted) {
    const version = readRevision()
    const current = readCurrent()
    const key = JSON.stringify({
      activity: current.activity,
      location: current.location,
      start: current.start,
      end: current.end,
      resting: current.resting,
      duePromises: current.duePromises,
      summary: current.summary,
    })
    if (key !== previousKey) {
      previousKey = key
      yield current
    }
    const stepAbort = new AbortController()
    const raceSignal = AbortSignal.any([combined, stepAbort.signal])
    let timer: ReturnType<typeof setTimeout> | undefined
    const changeWait = waitForChange(version, raceSignal)
    changeWait.catch((error: unknown) => {
      if (!raceSignal.aborted) onStepError(error)
    })
    try {
      await Promise.race([
        changeWait,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 60_000)
          timer.unref()
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      stepAbort.abort()
    }
  }
  combined.throwIfAborted()
}

/**
 * 校验自主调度配置 RPC 参数并规范化目标主会话标识。
 * @param rawEnabled - 原始自主调度开关输入。
 * @param rawSession - 原始目标主会话标识输入。
 * @returns 已校验的开关布尔值与规范化后的会话标识（空串归一化为 `null`）。
 */
export function validateAutoScheduleArgs(
  rawEnabled: unknown,
  rawSession: unknown,
): { readonly enabled: boolean; readonly sessionId: string | null } {
  if (typeof rawEnabled !== 'boolean') {
    throw new Error('companion: 自主调度开关必须为布尔值。')
  }
  if (rawSession !== null && typeof rawSession !== 'string') {
    throw new Error('companion: 目标主会话标识无效。')
  }
  const sessionId = typeof rawSession === 'string' && rawSession.trim().length > 0 ? rawSession.trim() : null
  return { enabled: rawEnabled, sessionId }
}
