/** 自主生活调度器的模型探测、语音通话与免打扰守卫、凭据异常归类与退避辅助。 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { isAgentModelAvailable } from './generation.ts'
import type { LifeSettings } from './life.ts'
import type { CompanionScheduleSlot } from './life-scheduler.ts'
import { getOptionalService, isRecord, localDay, pickDefined } from './shared.ts'
import type { CompanionGenerationKind } from './types.ts'

/** 托管定时任务统一使用的标题与标识前缀，用于精准识别与卸载清理。 */
export const COMPANION_SCHEDULE_PREFIX = 'avenlo-companion:'

export interface ManagedScheduleRecord {
  readonly id: string
  readonly kind: string
  readonly title: string
  readonly prompt: string
  readonly time?: string
  readonly timeZone?: string
  readonly weekdays?: readonly number[]
  readonly expression?: string
  readonly sessionId?: string
  readonly status?: 'active' | 'inactive'
}

export interface ScheduleServiceAccess {
  list(request: { sessionId: SessionId }): Promise<readonly ManagedScheduleRecord[]>
  delete(request: { sessionId: SessionId; id: string }, signal?: AbortSignal): Promise<unknown>
  catalog?(): Promise<readonly ManagedScheduleRecord[]>
}

function isScheduleServiceAccess(value: unknown): value is ScheduleServiceAccess {
  return isRecord(value)
    && typeof value['list'] === 'function'
    && typeof value['delete'] === 'function'
}

/**
 * 解析可选的定时任务服务访问接口。
 * @param ctx - 插件宿主上下文。
 * @returns 可用时返回 {@link ScheduleServiceAccess}，否则返回 `undefined`。
 */
export function resolveScheduleService(ctx: Context): ScheduleServiceAccess | undefined {
  const candidate = getOptionalService(ctx, 'schedule')
  return isScheduleServiceAccess(candidate) ? candidate : undefined
}

/**
 * 计算给定毫秒时刻下一本地公历日键（`YYYY-MM-DD`）。
 * @param now - 当前 Unix 毫秒时间戳。
 * @returns 明日日期键。
 */
export function nextLocalDay(now: number): string {
  const d = new Date(now)
  return localDay(new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime())
}

export const GENERATION_KIND_BY_SLOT: Readonly<Record<CompanionScheduleSlot, CompanionGenerationKind>> = {
  diary: 'diary',
  dayplan: 'dayplan',
  'review-weekly': 'weekly',
  'review-monthly': 'monthly',
  schedule: 'schedule',
}

/**
 * 检查指定生活槽位是否在用户设置中启用。
 * @param slot - 调度槽位。
 * @param settings - 当前生活设置。
 * @returns 启用时返回 `true`。
 */
export function isSlotEnabled(slot: CompanionScheduleSlot, settings: LifeSettings): boolean {
  switch (slot) {
    case 'diary': return settings.diaryEnabled
    case 'dayplan': return settings.dayplanEnabled
    case 'review-weekly':
    case 'review-monthly': return settings.reviewEnabled
    case 'schedule': return settings.scheduleEnabled
  }
}

/**
 * 计算当日可重试失败后的下次退避记录。
 * @param prev - 当日先前的失败记录。
 * @param day - 当前本地公历日。
 * @param now - 当前毫秒时间戳。
 * @param minutesByAttempt - 按尝试次数递增的冷却分钟数。
 * @returns 新的退避状态记录。
 */
export function nextBackoffEntry(
  prev: { readonly day: string; readonly attempts: number } | undefined,
  day: string,
  now: number,
  minutesByAttempt: readonly [number, number, number, number],
): { readonly day: string; readonly attempts: number; readonly nextRetryAt: number } {
  const attempts = prev !== undefined && prev.day === day ? prev.attempts + 1 : 1
  const delayMin = minutesByAttempt[Math.min(attempts, minutesByAttempt.length) - 1] ?? minutesByAttempt[3]
  return { day, attempts, nextRetryAt: now + delayMin * 60_000 }
}

export interface SilentConfigIssue {
  readonly signature: string
  readonly message: string
}

export interface SilentModelInspection {
  readonly available: boolean
  readonly modelKey: string
  readonly issue?: SilentConfigIssue
}

/**
 * 将 JS 星期（0=周日）映射为 ISO 星期（1..7）。
 * @param jsWeekday - `Date#getDay()` 返回值。
 * @returns ISO 星期序号。
 */
export function toIsoWeekday(jsWeekday: number): number {
  return jsWeekday === 0 ? 7 : jsWeekday
}

/**
 * 从错误链中识别缺失凭据或未配置适配器等静态配置故障。
 * @param error - 捕获到的原始异常。
 * @returns 识别到配置故障时返回去重签名与说明，否则返回 `undefined`。
 */
export function extractConfigCredentialError(error: unknown): SilentConfigIssue | undefined {
  const queue: unknown[] = [error]
  const seen = new Set<unknown>()
  let firstMessage = ''
  while (queue.length > 0 && seen.size < 6) {
    const current = queue.shift()
    if (current === undefined || current === null || seen.has(current)) continue
    seen.add(current)
    let code = ''
    let msg = ''
    if (current instanceof Error) {
      msg = current.message.trim()
      const maybeCode: unknown = Reflect.get(current, 'code')
      if (typeof maybeCode === 'string') code = maybeCode.trim()
      if (current.cause !== undefined) queue.push(current.cause)
    } else if (isRecord(current)) {
      if (typeof current['code'] === 'string') code = current['code'].trim()
      if (typeof current['message'] === 'string') msg = current['message'].trim()
      if (current['cause'] !== undefined) queue.push(current['cause'])
    } else if (typeof current === 'string') {
      msg = current.trim()
    }
    if (!firstMessage && msg) firstMessage = msg
    if (code === 'MISSING_CREDENTIAL' || code === 'NO_ADAPTER' || code === 'INVALID_CREDENTIAL') {
      return {
        signature: `${code}:${msg || firstMessage}`,
        message: msg || firstMessage || code,
      }
    }
    const lower = msg.toLowerCase()
    if (
      lower.includes('missing_credential')
      || lower.includes('no_adapter')
      || lower.includes('invalid_credential')
      || lower.includes('api key')
      || lower.includes('api_key')
      || lower.includes('missing credential')
      || lower.includes('no adapter')
      || msg.includes('尚未配置可用的默认模型')
    ) {
      return {
        signature: `CONFIG:${msg}`,
        message: msg,
      }
    }
  }
  return undefined
}

/**
 * 提取当前静默生成路由键，用于单日配置错误去重。
 * @param ctx - 插件宿主上下文。
 * @param preferredAgent - 可选首选根 Agent。
 * @returns 描述当前路由与可用状态的键串。
 */
export function readSilentModelKey(ctx: Context, preferredAgent?: Agent): string {
  const llm = getOptionalService(ctx, 'llm')
  const availableFlag = isRecord(llm) ? String(llm['available'] !== false) : 'no-llm'
  if (preferredAgent !== undefined) {
    const opts: unknown = preferredAgent.options
    if (isRecord(opts)) {
      const p = typeof opts['provider'] === 'string' ? opts['provider'].trim() : ''
      const m = typeof opts['model'] === 'string' ? opts['model'].trim() : ''
      if (p && m) return `agent:${p}:${m}:${availableFlag}`
    }
  }
  const defaultModel = getOptionalService(ctx, 'agentDefaultModel')
  if (isRecord(defaultModel) && typeof defaultModel['currentSelection'] === 'function') {
    try {
      const sel: unknown = Reflect.apply(defaultModel['currentSelection'], defaultModel, [])
      if (isRecord(sel)) {
        const p = typeof sel['provider'] === 'string' ? sel['provider'].trim() : ''
        const m = typeof sel['model'] === 'string' ? sel['model'].trim() : ''
        return `default:${p}:${m}:${availableFlag}`
      }
    } catch (error) {
      ctx.logger.debug('companion: describeModelKey selection failed: %s', error)
      return `default:err:${availableFlag}`
    }
  }
  return `default:none:${availableFlag}`
}

/**
 * 检查当前后台静默生成是否具备可用的模型适配器与凭据。
 * @param ctx - 插件宿主上下文。
 * @param preferredAgent - 可选首选根 Agent。
 * @param signal - 异步模型解析取消信号。
 * @returns 模型可用性及可选静态配置告警。
 */
export async function inspectSilentModelAvailability(
  ctx: Context,
  preferredAgent?: Agent,
  signal?: AbortSignal,
): Promise<SilentModelInspection> {
  const modelKey = readSilentModelKey(ctx, preferredAgent)
  if (preferredAgent !== undefined && await isAgentModelAvailable(ctx, preferredAgent, signal)) {
    return { available: true, modelKey }
  }
  const llm = getOptionalService(ctx, 'llm')
  if (!isRecord(llm) || llm['available'] === false || typeof llm['prepareCall'] !== 'function') {
    return { available: false, modelKey }
  }
  const defaultModel = getOptionalService(ctx, 'agentDefaultModel')
  if (!isRecord(defaultModel) || typeof defaultModel['currentSelection'] !== 'function') {
    if (preferredAgent !== undefined) {
      const opts: unknown = preferredAgent.options
      if (isRecord(opts)) {
        const p = typeof opts['provider'] === 'string' ? opts['provider'].trim() : ''
        if (p && typeof llm['hasAdapter'] === 'function' && Reflect.apply(llm['hasAdapter'], llm, [p]) === false) {
          return {
            available: false,
            modelKey,
            issue: { signature: `NO_ADAPTER:${p}`, message: `no adapter registered for provider "${p}"` },
          }
        }
      }
    }
    return { available: false, modelKey }
  }
  let selection: unknown
  try {
    selection = Reflect.apply(defaultModel['currentSelection'], defaultModel, [])
  } catch (selectionError: unknown) {
    return { available: false, modelKey, ...pickDefined({ issue: extractConfigCredentialError(selectionError) }) }
  }
  const noModelIssue = { signature: 'NO_DEFAULT_MODEL', message: 'companion: 当前尚未配置可用的默认模型，无法后台生成。' }
  if (!isRecord(selection)) return { available: false, modelKey, issue: noModelIssue }
  const provider = typeof selection['provider'] === 'string' ? selection['provider'].trim() : ''
  const model = typeof selection['model'] === 'string' ? selection['model'].trim() : ''
  if (!provider || !model) return { available: false, modelKey, issue: noModelIssue }
  if (typeof llm['hasAdapter'] === 'function' && Reflect.apply(llm['hasAdapter'], llm, [provider]) === false) {
    return { available: false, modelKey, issue: { signature: `NO_ADAPTER:${provider}`, message: `no adapter registered for provider "${provider}"` } }
  }
  if (typeof llm['providerRetryPolicy'] === 'function') {
    try { Reflect.apply(llm['providerRetryPolicy'], llm, [provider]) }
    catch (policyError: unknown) {
      return { available: false, modelKey, ...pickDefined({ issue: extractConfigCredentialError(policyError) }) }
    }
  }
  if (typeof llm['resolveModelInfo'] === 'function') {
    try { await Promise.resolve(Reflect.apply(llm['resolveModelInfo'], llm, [provider, model, signal])) }
    catch (resolveError: unknown) {
      return { available: false, modelKey, ...pickDefined({ issue: extractConfigCredentialError(resolveError) }) }
    }
  }
  return { available: true, modelKey }
}

/**
 * 简化版布尔模型可用性查询。
 * @param ctx - 插件宿主上下文。
 * @param preferredAgent - 可选首选根 Agent。
 * @param signal - 异步模型解析取消信号。
 * @returns 可用时返回 `true`。
 */
export async function isSilentModelAvailable(
  ctx: Context,
  preferredAgent?: Agent,
  signal?: AbortSignal,
): Promise<boolean> {
  return (await inspectSilentModelAvailability(ctx, preferredAgent, signal)).available
}

/**
 * 判断托管任务记录是否属于 `avenlo-companion:` 命名空间。
 * @param record - 调度器任务记录。
 * @returns 归属搭子托管时返回 `true`。
 */
export function isManagedRecord(record: Pick<ManagedScheduleRecord, 'id' | 'title'>): boolean {
  return record.title.startsWith(COMPANION_SCHEDULE_PREFIX) || record.id.startsWith(COMPANION_SCHEDULE_PREFIX)
}

function collectionHasEntries(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0
  if (value instanceof Set || value instanceof Map) return value.size > 0
  return false
}

function isVoiceServiceActive(
  voice: unknown,
  sessionId?: string,
  logger?: Context['logger'],
): boolean {
  if (!isRecord(voice)) return false
  for (const flag of ['active', 'inCall', 'calling', 'hasActiveCall'] as const) {
    if (voice[flag] === true) return true
  }
  if (typeof voice['activeCallCount'] === 'number' && voice['activeCallCount'] > 0) return true
  if (typeof voice['activeSessionId'] === 'string' && voice['activeSessionId'].trim().length > 0) return true
  for (const collectionKey of ['activeCalls', 'activeSessions', 'calls'] as const) {
    if (collectionHasEntries(voice[collectionKey])) return true
  }
  for (const methodName of ['hasActiveCall', 'isActive', 'isInCall', 'isCallActive', 'hasActiveCalls'] as const) {
    const fn = voice[methodName]
    if (typeof fn === 'function') {
      try {
        if (Reflect.apply(fn, voice, sessionId === undefined ? [] : [sessionId]) === true) return true
        if (sessionId !== undefined && Reflect.apply(fn, voice, []) === true) return true
      } catch (error) {
        logger?.debug('companion: optional voice method %s probe skipped: %s', methodName, error)
      }
    }
  }
  for (const listMethod of ['activeSessions', 'listActiveCalls', 'activeCallCount', 'calls'] as const) {
    const fn = voice[listMethod]
    if (typeof fn === 'function') {
      try {
        const res: unknown = Reflect.apply(fn, voice, [])
        if (typeof res === 'number' && res > 0) return true
        if (collectionHasEntries(res)) return true
      } catch (error) {
        logger?.debug('companion: optional voice collection %s probe skipped: %s', listMethod, error)
      }
    }
  }
  for (const statusMethod of ['status', 'getState'] as const) {
    const fn = voice[statusMethod]
    if (typeof fn === 'function') {
      try {
        const result: unknown = Reflect.apply(fn, voice, sessionId === undefined ? [] : [sessionId])
        if (isRecord(result)) {
          if (result['active'] === true || result['inCall'] === true) return true
          const state = result['state']
          if (state === 'active' || state === 'connected' || state === 'connecting' || state === 'speaking') {
            return true
          }
        }
      } catch (error) {
        logger?.debug('companion: optional voice status %s probe skipped: %s', statusMethod, error)
      }
    }
  }
  return false
}

/**
 * 判断当前（或指定主会话）是否存在活跃语音通话，用于抑制主动搭话与打断冲突。
 * @param ctx - 当前 Cordis 上下文。
 * @param sessionId - 可选目标会话标识，缺省时检查全局通话状态。
 * @returns 当任一语音服务处于通话或播报活跃状态时返回 `true`。
 */
export function isVoiceCallActive(ctx: Context, sessionId?: string): boolean {
  return isVoiceServiceActive(getOptionalService(ctx, 'avenloVoicePresence'), sessionId, ctx.logger)
    || isVoiceServiceActive(getOptionalService(ctx, 'avenloVoice'), sessionId, ctx.logger)
}

/**
 * 检查可选 `avenloDesktopPulse` 是否处于全屏免打扰或会议暂停状态（`paused && (category === 'dnd' || category === 'meeting')`）。
 * @param ctx - 当前 Cordis 上下文。
 * @returns 命中免打扰或会议状态时返回 `true`，未安装、普通未启用或常规活动时返回 `false`。
 */
export function isDesktopDndActive(ctx: Context): boolean {
  const pulse = getOptionalService(ctx, 'avenloDesktopPulse')
  if (!isRecord(pulse) || typeof pulse['current'] !== 'function') return false
  try {
    const snap: unknown = Reflect.apply(pulse['current'], pulse, [])
    if (!isRecord(snap) || snap['paused'] !== true) return false
    const category = snap['category']
    const pauseReason = snap['pauseReason']
    return category === 'dnd'
      || category === 'meeting'
      || pauseReason === 'dnd-fullscreen'
      || pauseReason === 'meeting'
  } catch (pulseError) {
    ctx.logger.debug('companion: desktop pulse DND probe failed: %s', pulseError)
    return false
  }
}

/**
 * 等待同步批次完成，同时支持由调用方取消信号提前解除等待。
 * @param batch - 共享同步批次 Promise。
 * @param signal - 可选调用方取消信号。
 */
export function awaitWithAbortSignal(batch: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) return batch
  return new Promise<void>((resolve, reject) => {
    const rejectAborted = (): void => {
      try {
        signal.throwIfAborted()
        reject(new Error('companion: schedule sync aborted'))
      } catch (error: unknown) {
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    }
    if (signal.aborted) {
      rejectAborted()
      return
    }
    const onAbort = (): void => {
      rejectAborted()
    }
    signal.addEventListener('abort', onAbort, { once: true })
    batch.then(
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}
