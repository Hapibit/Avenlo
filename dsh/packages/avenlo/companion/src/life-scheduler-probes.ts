/** 自主生活调度器的模型探测、语音通话与免打扰守卫、凭据异常归类与退避辅助（强类型服务守卫）。 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { isAgentModelAvailable } from './generation.ts'
import type { LifeSettings } from './life.ts'
import type { CompanionScheduleSlot } from './life-scheduler.ts'
import {
  readDefaultModelSelectionService,
  readDesktopPulseService,
  readLlmService,
  readVoiceProbeService,
  type VoicePresenceProbePort,
} from './service-contracts.ts'
import { isRecord, localDay, pickDefined } from './shared.ts'
import type { CompanionGenerationKind } from './types.ts'

/** 历史保留标识前缀常量（仅用于诊断兼容，不再读写外部 ScheduleService）。 */
export const COMPANION_SCHEDULE_PREFIX = 'avenlo-companion:'

/** 计算给定毫秒时刻下一本地公历日键（`YYYY-MM-DD`）。 */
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

/** 检查指定生活槽位是否在用户设置中启用。 */
export function isSlotEnabled(slot: CompanionScheduleSlot, settings: LifeSettings): boolean {
  switch (slot) {
    case 'diary': return settings.diaryEnabled
    case 'dayplan': return settings.dayplanEnabled
    case 'review-weekly':
    case 'review-monthly': return settings.reviewEnabled
    case 'schedule': return settings.scheduleEnabled
  }
}

/** 计算当日可重试失败后的下次退避记录。 */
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

/** 将 JS 星期（0=周日）映射为 ISO 星期（1..7）。 */
export function toIsoWeekday(jsWeekday: number): number {
  return jsWeekday === 0 ? 7 : jsWeekday
}

/** 从错误链中识别缺失凭据或未配置适配器等静态配置故障。 */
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
      if ('code' in current && typeof current.code === 'string') code = current.code.trim()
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
      return { signature: `${code}:${msg || firstMessage}`, message: msg || firstMessage || code }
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
      return { signature: `CONFIG:${msg}`, message: msg }
    }
  }
  return undefined
}

/** 提取当前静默生成路由键，用于单日配置错误去重。 */
export function readSilentModelKey(ctx: Context, preferredAgent?: Agent): string {
  const llm = readLlmService(ctx)
  const availableFlag = llm !== undefined ? String(llm.available !== false) : 'no-llm'
  if (preferredAgent !== undefined) {
    const opts: unknown = preferredAgent.options
    if (isRecord(opts)) {
      const p = typeof opts['provider'] === 'string' ? opts['provider'].trim() : ''
      const m = typeof opts['model'] === 'string' ? opts['model'].trim() : ''
      if (p && m) return `agent:${p}:${m}:${availableFlag}`
    }
  }
  const defaultModel = readDefaultModelSelectionService(ctx)
  if (defaultModel !== undefined) {
    try {
      const sel = defaultModel.currentSelection()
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

/** 检查当前后台静默生成是否具备可用的模型适配器与凭据。 */
export async function inspectSilentModelAvailability(
  ctx: Context,
  preferredAgent?: Agent,
  signal?: AbortSignal,
): Promise<SilentModelInspection> {
  const modelKey = readSilentModelKey(ctx, preferredAgent)
  if (preferredAgent !== undefined && await isAgentModelAvailable(ctx, preferredAgent, signal)) {
    return { available: true, modelKey }
  }
  const llm = readLlmService(ctx)
  if (llm === undefined || llm.available === false || typeof llm.prepareCall !== 'function') {
    return { available: false, modelKey }
  }
  const defaultModel = readDefaultModelSelectionService(ctx)
  if (defaultModel === undefined) {
    if (preferredAgent !== undefined) {
      const opts: unknown = preferredAgent.options
      if (isRecord(opts)) {
        const p = typeof opts['provider'] === 'string' ? opts['provider'].trim() : ''
        if (p && typeof llm.hasAdapter === 'function' && llm.hasAdapter(p) === false) {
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
    selection = defaultModel.currentSelection()
  } catch (selectionError: unknown) {
    return { available: false, modelKey, ...pickDefined({ issue: extractConfigCredentialError(selectionError) }) }
  }
  const noModelIssue = { signature: 'NO_DEFAULT_MODEL', message: 'companion: 当前尚未配置可用的默认模型，无法后台生成。' }
  if (!isRecord(selection)) return { available: false, modelKey, issue: noModelIssue }
  const provider = typeof selection['provider'] === 'string' ? selection['provider'].trim() : ''
  const model = typeof selection['model'] === 'string' ? selection['model'].trim() : ''
  if (!provider || !model) return { available: false, modelKey, issue: noModelIssue }
  if (typeof llm.hasAdapter === 'function' && llm.hasAdapter(provider) === false) {
    return { available: false, modelKey, issue: { signature: `NO_ADAPTER:${provider}`, message: `no adapter registered for provider "${provider}"` } }
  }
  if (typeof llm.providerRetryPolicy === 'function') {
    try { llm.providerRetryPolicy(provider) }
    catch (policyError: unknown) {
      return { available: false, modelKey, ...pickDefined({ issue: extractConfigCredentialError(policyError) }) }
    }
  }
  if (typeof llm.resolveModelInfo === 'function') {
    try { await Promise.resolve(llm.resolveModelInfo(provider, model, signal)) }
    catch (resolveError: unknown) {
      return { available: false, modelKey, ...pickDefined({ issue: extractConfigCredentialError(resolveError) }) }
    }
  }
  return { available: true, modelKey }
}

/** 简化版布尔模型可用性查询。 */
export async function isSilentModelAvailable(
  ctx: Context,
  preferredAgent?: Agent,
  signal?: AbortSignal,
): Promise<boolean> {
  return (await inspectSilentModelAvailability(ctx, preferredAgent, signal)).available
}

function collectionHasEntries(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0
  if (value instanceof Set || value instanceof Map) return value.size > 0
  return false
}

interface CallableVoiceProbe {
  hasActiveCall?(sessionId?: string): unknown
  isActive?(sessionId?: string): unknown
  isInCall?(sessionId?: string): unknown
  isCallActive?(sessionId?: string): unknown
  hasActiveCalls?(sessionId?: string): unknown
  activeSessions?(): unknown
  listActiveCalls?(): unknown
  activeCallCount?(): unknown
  calls?(): unknown
  status?(sessionId?: string): unknown
  getState?(sessionId?: string): unknown
}

function invokeOptionalBoolProbe(
  target: CallableVoiceProbe,
  methodName: 'hasActiveCall' | 'isActive' | 'isInCall' | 'isCallActive' | 'hasActiveCalls',
  sessionId: string | undefined,
  logger?: Context['logger'],
): boolean {
  if (typeof target[methodName] !== 'function') return false
  try {
    if (sessionId !== undefined && target[methodName](sessionId) === true) return true
    if (target[methodName]() === true) return true
  } catch (error) {
    logger?.debug('companion: optional voice method %s probe skipped: %s', methodName, error)
  }
  return false
}

function invokeOptionalCollectionProbe(
  target: CallableVoiceProbe,
  methodName: 'activeSessions' | 'listActiveCalls' | 'activeCallCount' | 'calls',
  logger?: Context['logger'],
): boolean {
  if (typeof target[methodName] !== 'function') return false
  try {
    const res: unknown = target[methodName]()
    if (typeof res === 'number' && res > 0) return true
    if (collectionHasEntries(res)) return true
  } catch (error) {
    logger?.debug('companion: optional voice collection %s probe skipped: %s', methodName, error)
  }
  return false
}

function invokeOptionalStatusProbe(
  target: CallableVoiceProbe,
  methodName: 'status' | 'getState',
  sessionId: string | undefined,
  logger?: Context['logger'],
): boolean {
  if (typeof target[methodName] !== 'function') return false
  try {
    const result: unknown = sessionId === undefined ? target[methodName]() : target[methodName](sessionId)
    if (isRecord(result)) {
      if (result['active'] === true || result['inCall'] === true) return true
      const state = result['state']
      if (state === 'active' || state === 'connected' || state === 'connecting' || state === 'speaking') return true
    }
  } catch (error) {
    logger?.debug('companion: optional voice status %s probe skipped: %s', methodName, error)
  }
  return false
}

function isVoiceServiceActive(
  voice: VoicePresenceProbePort | undefined,
  sessionId?: string,
  logger?: Context['logger'],
): boolean {
  if (voice === undefined) return false
  if (voice.active === true || voice.inCall === true || voice.calling === true || voice.hasActiveCall === true) return true
  if (typeof voice.activeCallCount === 'number' && voice.activeCallCount > 0) return true
  if (typeof voice.activeSessionId === 'string' && voice.activeSessionId.trim().length > 0) return true
  if (collectionHasEntries(voice.activeCalls) || collectionHasEntries(voice.activeSessions) || collectionHasEntries(voice.calls)) {
    return true
  }
  const callable: CallableVoiceProbe = voice as CallableVoiceProbe
  for (const methodName of ['hasActiveCall', 'isActive', 'isInCall', 'isCallActive', 'hasActiveCalls'] as const) {
    if (invokeOptionalBoolProbe(callable, methodName, sessionId, logger)) return true
  }
  for (const listMethod of ['activeSessions', 'listActiveCalls', 'activeCallCount', 'calls'] as const) {
    if (invokeOptionalCollectionProbe(callable, listMethod, logger)) return true
  }
  for (const statusMethod of ['status', 'getState'] as const) {
    if (invokeOptionalStatusProbe(callable, statusMethod, sessionId, logger)) return true
  }
  return false
}

/** 判断当前（或指定主会话）是否存在活跃语音通话，用于抑制主动搭话与打断冲突。 */
export function isVoiceCallActive(ctx: Context, sessionId?: string): boolean {
  return isVoiceServiceActive(readVoiceProbeService(ctx, 'avenloVoicePresence'), sessionId, ctx.logger)
    || isVoiceServiceActive(readVoiceProbeService(ctx, 'avenloVoice'), sessionId, ctx.logger)
}

/** 检查可选 `avenloDesktopPulse` 是否处于全屏免打扰或会议暂停状态。 */
export function isDesktopDndActive(ctx: Context): boolean {
  const pulse = readDesktopPulseService(ctx)
  if (pulse === undefined) return false
  try {
    const snap: unknown = pulse.current()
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

/** 等待同步批次完成，同时支持由调用方取消信号提前解除等待。 */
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
    if (signal.aborted) { rejectAborted(); return }
    const onAbort = (): void => { rejectAborted() }
    signal.addEventListener('abort', onAbort, { once: true })
    batch.then(
      () => { signal.removeEventListener('abort', onAbort); resolve() },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}
