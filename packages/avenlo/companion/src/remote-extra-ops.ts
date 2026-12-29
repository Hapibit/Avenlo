/** `CompanionUiRemote` 抽取出的纯流式与校验辅助函数（不绕过调用方拥有者鉴权）。 */
import type { CompanionAmbientNow, CompanionLifestyleView } from './types.ts'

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

const PASSIVE_STREAM_TICK_MS = 60_000

async function waitForChangeOrTick(
  waitForChange: (version: number, raceSignal: AbortSignal) => Promise<void>,
  version: number,
  combined: AbortSignal,
  tickMs: number,
  onStepError?: (error: unknown) => void,
): Promise<void> {
  const stepAbort = new AbortController()
  const raceSignal = AbortSignal.any([combined, stepAbort.signal])
  let timer: ReturnType<typeof setTimeout> | undefined
  const changeWait = waitForChange(version, raceSignal)
  changeWait.catch((error: unknown) => {
    if (!raceSignal.aborted) onStepError?.(error)
  })
  try {
    await Promise.race([
      changeWait,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, tickMs)
        timer.unref()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    stepAbort.abort()
  }
}

function lifestyleVisualFingerprint(view: CompanionLifestyleView): string {
  const { body, life } = view
  return JSON.stringify({
    day: body.day,
    month: body.month,
    moodEnabled: body.moodEnabled,
    moodLabel: body.moodLabel,
    phase: body.phase,
    flow: body.flow,
    pain: body.pain,
    dream: body.dream,
    symptoms: body.symptoms,
    emotionCandidates: body.emotionCandidates,
    physical: {
      hunger: Math.round(body.physical.hunger * 100),
      thirst: Math.round(body.physical.thirst * 100),
      sleepiness: Math.round(body.physical.sleepiness * 100),
      glucose: Math.round(body.physical.glucose * 100),
      coreTemp: body.physical.coreTemp,
      sleeping: body.physical.sleeping,
      sleepMode: body.physical.sleepMode,
    },
    derived: body.derived.map(metric => [metric.key, metric.value]),
    neurotransmitters: body.neurotransmitters.map(metric => [metric.key, metric.value]),
    state: body.state.map(metric => [metric.key, metric.value]),
    todayDate: life.today?.date ?? null,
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
    await waitForChangeOrTick(waitForChange, version, combined, PASSIVE_STREAM_TICK_MS, onStepError)
  }
  combined.throwIfAborted()
}

/**
 * 推送桌宠表达需要的去重静默判定与模拟心情标签流；除修订号变更外，每 60 秒复查时间衰减并在标签变化时推送。
 * @param input - 表达读取、修订号等待与组合取消信号。
 * @returns 去重后的表达状态异步流。
 */
export async function* streamExpressionChanges(input: {
  readonly signal: AbortSignal
  readonly readCurrent: () => { silent: boolean; moodLabel: string }
  readonly readRevision: () => number
  readonly waitForChange: (version: number, signal: AbortSignal) => Promise<void>
  readonly tickMs?: number
  readonly onStepError?: (error: unknown) => void
}): AsyncIterable<{ silent: boolean; moodLabel: string }> {
  const { signal: combined, readCurrent, readRevision, waitForChange, tickMs = PASSIVE_STREAM_TICK_MS, onStepError } = input
  let previous: { silent: boolean; moodLabel: string } | undefined
  while (!combined.aborted) {
    const version = readRevision()
    const current = readCurrent()
    if (previous?.silent !== current.silent || previous.moodLabel !== current.moodLabel) {
      previous = current
      yield current
    }
    await waitForChangeOrTick(waitForChange, version, combined, tickMs, onStepError)
  }
  combined.throwIfAborted()
}

/**
 * 推送搭子可见设置与状态的修订号变更流。
 * @param input - 修订号读取、等待与组合取消信号。
 * @returns 递增修订号异步流。
 */
export async function* streamSettingsRevisions(input: {
  readonly signal: AbortSignal
  readonly readRevision: () => number
  readonly waitForChange: (version: number, signal: AbortSignal) => Promise<void>
}): AsyncIterable<number> {
  const { signal: combined, readRevision, waitForChange } = input
  try {
    while (!combined.aborted) {
      const version = readRevision()
      yield version
      await waitForChange(version, combined)
    }
  } catch (error) {
    if (!combined.aborted) throw error
  }
}

/**
 * 推送指定日与指定月的生活页与身体面板整合视图流；除显式修订号变更外，每 60 秒重算结算值并在展示数值变化时去重推送。
 * @param input - 视图读取、修订号等待与组合取消信号。
 * @returns 生活与身体概览异步流。
 */
export async function* streamLifestyleChanges(input: {
  readonly signal: AbortSignal
  readonly readCurrent: () => CompanionLifestyleView
  readonly readRevision: () => number
  readonly waitForChange: (version: number, signal: AbortSignal) => Promise<void>
  readonly tickMs?: number
  readonly onStepError?: (error: unknown) => void
}): AsyncIterable<CompanionLifestyleView> {
  const { signal: combined, readCurrent, readRevision, waitForChange, tickMs = PASSIVE_STREAM_TICK_MS, onStepError } = input
  let lastYieldedVersion: number | undefined
  let lastVisualKey: string | undefined
  while (!combined.aborted) {
    const version = readRevision()
    const current = readCurrent()
    const visualKey = lifestyleVisualFingerprint(current)
    if (lastYieldedVersion === undefined || version !== lastYieldedVersion || visualKey !== lastVisualKey) {
      lastYieldedVersion = version
      lastVisualKey = visualKey
      yield current
    }
    await waitForChangeOrTick(waitForChange, version, combined, tickMs, onStepError)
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
