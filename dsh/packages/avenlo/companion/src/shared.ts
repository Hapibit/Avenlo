/** 搭子模块共享的无副作用基础校验、边界裁剪与宿主轻量辅助。 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ConfigureCall, LlmCallControls, LlmResolvedModelInfo, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { checkNoCredentialRetention } from './growth-retention.ts'
import type { LifeCommand } from './life.ts'
import {
  readDebugLogger,
  readMemoryContextService,
  readToolDeferralService,
  type OptionalServiceReader,
} from './service-contracts.ts'

import { isRecord } from './record-guard.ts'

/** 可选 Cordis 服务只读查询接口（避免未声明服务类型直接触发 unsafe-assignment）。 */
export type OptionalServiceLookup = OptionalServiceReader

export { isRecord }

/**
 * 按最大 UTF-16 码元长度安全截断文本，绝不在高代理项（`0xD800`–`0xDBFF`）与低代理项之间劈裂代理对。
 * @param text - 原始输入文本。
 * @param maxCodeUnits - 允许保留的最大 UTF-16 码元数量（非正数时返回空串）。
 * @returns 截断后保证 UTF-16 良构的字符串。
 */
export function sliceUtf16Safe(text: string, maxCodeUnits: number): string {
  const limit = Math.max(0, Math.trunc(maxCodeUnits))
  if (limit === 0) return ''
  if (text.length <= limit) return text
  let end = limit
  const last = text.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return text.slice(0, end)
}

export function errnoCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
}

export function isEnoent(error: unknown): boolean {
  return errnoCode(error) === 'ENOENT'
}

export function pickDefined<T extends Record<string, unknown>>(source: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined) result[key] = value
  }
  return result as { [K in keyof T]?: Exclude<T[K], undefined> }
}

export function localDay(epochMs = Date.now()): string {
  const date = new Date(epochMs)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${String(date.getFullYear()).padStart(4, '0')}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** 将 UTC 毫秒时间戳格式化为 `YYYY-MM-DD`。 */
export function formatDayUtc(epochMs: number): string {
  const date = new Date(epochMs)
  return `${String(date.getUTCFullYear()).padStart(4, '0')}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`
}

/** 稳定的 FNV-1a 32 位无符号哈希，供日程模板与场景轮换复用。 */
export function fnv1aHash(text: string): number {
  let hash = 2166136261
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

/** 解析 `HH:MM` 时钟为距当日零点的分钟数；非法时返回 `null`。 */
export function parseClockMinutes(clock: string, allow24 = false): number | null {
  const match = /^(\d{1,2}):(\d{2})$/u.exec(clock.trim())
  if (match === null) return null
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (!Number.isInteger(hours) || !Number.isInteger(minutes) || minutes > 59 || hours > 24) return null
  if (hours === 24 && (!allow24 || minutes !== 0)) return null
  return hours * 60 + minutes
}

/** 返回给定本地日历日 `23:59:59.999` 的毫秒时间戳。 */
export function dayEndMs(epochMs: number): number {
  const date = new Date(epochMs)
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 23, 59, 59, 999).getTime()
}

/** 将距当日零点的分钟数格式化为 `HH:MM`（自动钳制到 `00:00`–`24:00`）。 */
export function formatMinutesClock(totalMinutes: number): string {
  const clamped = Math.max(0, Math.min(24 * 60, Math.round(totalMinutes)))
  const hh = Math.floor(clamped / 60)
  const mm = clamped % 60
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`
}

/** 将小数小时钳制并按半小时/分钟格式输出为 `HH:MM`（支持 `00:00`–`24:00`）。 */
export function formatHalfHourClock(hour: number): string {
  const clamped = Math.max(0, Math.min(24, Math.round(hour * 2) / 2))
  return formatMinutesClock(clamped * 60)
}

/** 统一角色文本安全检查：命中凭据或敏感模式时返回 `false`。 */
export function isSafeRoleText(values: readonly (string | undefined)[]): boolean {
  try {
    checkNoCredentialRetention(values.filter((value): value is string => typeof value === 'string'))
    return true
  } catch (error: unknown) {
    if (!(error instanceof Error)) throw error
    return false
  }
}

/** 统一搭子模拟生活条目可见性判断（含共享角色产物与当前根会话）。 */
export function isCompanionLifeVisible(
  source: string | undefined,
  visibility: 'companion-role' | undefined,
  sessionId?: string,
): boolean {
  return source === sessionId
    || source === 'owner-ui'
    || source === 'builtin-default'
    || source === 'companion-role'
    || source === 'autonomous'
    || visibility === 'companion-role'
}

/** QQ 主人私聊、电脑桌面主对话、桌宠自由聊与非隔离语音通话跨端同步承诺的来源与历史会话标识常量。 */
export const QQ_OWNER_PROMISE_SOURCE = 'qq_owner_dm'
export const QQ_OWNER_LEGACY_CONVERSATION = 'avenlo-qq:owner_main'
export const DESKTOP_OWNER_PROMISE_SOURCE = 'desktop_owner_chat'
export const PET_OWNER_PROMISE_SOURCE = 'pet_ephemeral_chat'
export const VOICE_OWNER_PROMISE_SOURCE = 'avenlo-voice'

const GLOBAL_OWNER_CROSS_SURFACE_SOURCES: ReadonlySet<string> = new Set([
  QQ_OWNER_PROMISE_SOURCE,
  DESKTOP_OWNER_PROMISE_SOURCE,
  PET_OWNER_PROMISE_SOURCE,
  VOICE_OWNER_PROMISE_SOURCE,
])

/** 判断来源标识是否属于全局跨端主人承诺来源（QQ 私聊、电脑桌面主对话、桌宠自由聊或语音通话）。 */
export function isGlobalOwnerCrossSurfacePromiseSource(source: string | undefined): boolean {
  return source !== undefined && GLOBAL_OWNER_CROSS_SURFACE_SOURCES.has(source)
}

/** 判断承诺条目是否属于跨端全端可见的主人约定（覆盖 QQ 主人私聊、桌面主对话、桌宠自由聊、非隔离语音通话及旧库遗留行）。 */
export function isGlobalOwnerCrossSurfacePromise(
  item: { readonly source?: string; readonly conversation?: string },
): boolean {
  if (item.source === QQ_OWNER_PROMISE_SOURCE) {
    return item.conversation === '' || item.conversation === QQ_OWNER_LEGACY_CONVERSATION
  }
  if (
    item.source === DESKTOP_OWNER_PROMISE_SOURCE
    || item.source === PET_OWNER_PROMISE_SOURCE
    || item.source === VOICE_OWNER_PROMISE_SOURCE
  ) {
    return item.conversation === ''
  }
  return item.conversation === QQ_OWNER_LEGACY_CONVERSATION
    && (item.source === QQ_OWNER_LEGACY_CONVERSATION || item.source === '' || item.source === undefined)
}

/** 统一搭子待兑现约定可见性判断（全局模式消费共享与 QQ 主人跨端条目，指定会话模式另附该会话条目）。 */
export function isCompanionPromiseVisible(
  item: { readonly source: string; readonly conversation: string },
  sessionId?: string,
): boolean {
  return item.source === 'owner-ui'
    || item.conversation === ''
    || isGlobalOwnerCrossSurfacePromise(item)
    || (sessionId !== undefined && (item.source === sessionId || item.conversation === sessionId))
}

const NIGHT_SLEEP_ACTIVITY_RE = /睡觉|睡眠|入睡|睡觉中|睡着|就寝|夜间休息|还在睡/u
const NAP_ACTIVITY_RE = /小憩|午睡|午休|补觉/u
const WIND_DOWN_ACTIVITY_RE = /睡前/u
const POSITIVE_MOOD_TONE_RE = /开心|轻快|满足|期待|愉快|兴奋|明朗|欣慰|惬意|好奇|自在|安稳|踏实|舒畅/u
const FATIGUE_MOOD_TONE_RE = /累|困|倦|疲|低落|难受|焦虑|烦|耗神|没精神|透支/u

/** 判断活动名是否为夜间睡眠类。 */
export function isNightSleepActivityText(text: string): boolean {
  return NIGHT_SLEEP_ACTIVITY_RE.test(text)
}

/** 判断活动名是否为午休/小憩类。 */
export function isNapActivityText(text: string): boolean {
  return NAP_ACTIVITY_RE.test(text)
}

/** 判断活动名是否属于任意睡眠、小憩或睡前收尾类。 */
export function isSleepActivityText(text: string): boolean {
  return NIGHT_SLEEP_ACTIVITY_RE.test(text) || NAP_ACTIVITY_RE.test(text) || WIND_DOWN_ACTIVITY_RE.test(text)
}

/** 统一分类心情/日记文本的正向与疲惫基调。 */
export function classifyCompanionMoodTone(text: string): 'positive' | 'fatigue' | '' {
  if (FATIGUE_MOOD_TONE_RE.test(text)) return 'fatigue'
  if (POSITIVE_MOOD_TONE_RE.test(text)) return 'positive'
  return ''
}

/** NFKC 归一化并剥离空白与标点，用于活动与地点防重比对。 */
export function normalizeComparableText(raw: string): string {
  return raw.normalize('NFKC').replaceAll(/[\s·，。！？、：:；;（）()《》【】「」\-—_]/gu, '').toLowerCase()
}

export function lruSet<K, V>(cache: Map<K, V>, key: K, value: V, maxEntries: number): void {
  cache.delete(key)
  cache.set(key, value)
  while (cache.size > maxEntries) {
    const oldest = cache.keys().next()
    if (oldest.done) break
    cache.delete(oldest.value)
  }
}

export function bucketMinutesStep(rawMinutes: number, thresholdsDesc: readonly number[]): number {
  if (!Number.isFinite(rawMinutes)) return 0
  const minutes = Math.max(0, Math.trunc(rawMinutes))
  for (const step of thresholdsDesc) {
    if (minutes >= step) return step
  }
  return 0
}

export function getOptionalService(ctx: OptionalServiceLookup | undefined, name: string): unknown {
  return ctx?.get(name)
}

interface OptionalPlanModeService {
  get?(agent: Agent): { readonly active?: boolean; readonly pending?: boolean } | undefined
  isRestricted?(agent: Agent): boolean
}

interface OptionalAgentPresetsLookup {
  serviceFor?(agent: Agent, name: 'planMode'): unknown
}

function isPlanModeServiceRestricted(candidate: unknown, agent: Agent): boolean {
  if (!isRecord(candidate)) return false
  const plan: OptionalPlanModeService = candidate
  if (typeof plan.get === 'function') {
    const state: unknown = plan.get(agent)
    if (isRecord(state) && (state['active'] === true || state['pending'] === true)) return true
  }
  return typeof plan.isRestricted === 'function' && plan.isRestricted(agent)
}

function resolveContextPlanMode(ctx: Context, agent: Agent): unknown {
  const agentPresets = ctx.get('agentPresets') as OptionalAgentPresetsLookup | undefined
  const scoped = agentPresets?.serviceFor?.(agent, 'planMode')
  if (scoped !== undefined) return scoped
  return ctx.get('planMode')
}

/**
 * 判断目标 Agent 当前是否处于只读计划模式（含 `active: true` 与待生效的 `pending: true`）。
 * 优先解析 Preset 隔离的 `agentPresets.serviceFor(agent, 'planMode')`，未命中隔离服务时再回退上下文 `planMode`。
 */
export function isAgentInReadOnlyPlanMode(ctx: Context, agent: Agent): boolean {
  const agentPresets = agent.ctx.get('agentPresets') as OptionalAgentPresetsLookup | undefined
  const scopedFromAgent = agentPresets?.serviceFor?.(agent, 'planMode')
  if (scopedFromAgent !== undefined) return isPlanModeServiceRestricted(scopedFromAgent, agent)
  const hostPresets = ctx.get('agentPresets') as OptionalAgentPresetsLookup | undefined
  const scopedFromHost = hostPresets?.serviceFor?.(agent, 'planMode')
  if (scopedFromHost !== undefined) return isPlanModeServiceRestricted(scopedFromHost, agent)
  if (isPlanModeServiceRestricted(resolveContextPlanMode(agent.ctx, agent), agent)) return true
  return ctx !== agent.ctx && isPlanModeServiceRestricted(resolveContextPlanMode(ctx, agent), agent)
}

/**
 * 在只读计划模式（`active` 或 `pending`）下拦截搭子写入工具，拒绝副作用落盘。
 * @param ctx - 插件或工具注册上下文。
 * @param agent - 当前调用工具的根 Agent。
 * @param actionLabel - 用于错误提示的工具或操作标识。
 */
export function assertNotInPlanMode(ctx: Context, agent: Agent, actionLabel: string): void {
  if (isAgentInReadOnlyPlanMode(ctx, agent)) {
    throw new Error(`companion ${actionLabel}: 当前处于只读计划模式（plan mode），已阻止写入操作，请退出计划模式后重试。`)
  }
}

/** 为后台静默调用优先选择关闭或最低思考档位（`off`/`none`/`minimal`/`low`）。 */
export const pickLowReasoningEffort: ConfigureCall = (
  controls: Readonly<LlmCallControls>,
  modelInfo: Readonly<LlmResolvedModelInfo>,
): LlmCallControls => {
  const efforts = modelInfo.reasoning?.efforts
  if (efforts === undefined || efforts.length === 0) return { ...controls }
  const ids = efforts
    .map(item => item.id)
    .filter((id): id is ReasoningEffortId => typeof id === 'string' && id.length > 0)
  for (const preferred of ['off', 'none', 'minimal', 'low']) {
    const match = ids.find(id => String(id) === preferred)
    if (match !== undefined) return { ...controls, reasoningEffort: match }
  }
  const first = ids[0]
  return first === undefined ? { ...controls } : { ...controls, reasoningEffort: first }
}

/** 会话记忆隐私滤镜枚举切片（未安装记忆插件时默认 `'full'`）。 */
export type CompanionMemoryLens = 'full' | 'workspace' | 'incognito'

/** 判断当前会话隐私滤镜是否需要屏蔽跨会话个人成长、主观洞察、到期约定与跨会话生活记录（`'incognito'` 与 `'workspace'` 均隔离）。 */
export function isPersonalHistoryIsolatedLens(lens: CompanionMemoryLens): boolean {
  return lens === 'incognito' || lens === 'workspace'
}

function logCompanionLensDebug(ctx: OptionalServiceLookup, message: string, error: unknown): void {
  const logger = readDebugLogger(ctx)
  if (logger === undefined) return
  try {
    logger.debug(message, error)
  } catch (logErr: unknown) {
    console.warn(message, error, logErr)
  }
}

/**
 * 读取指定会话当前的记忆隐私滤镜；记忆服务未挂载时回退 `'full'`，
 * 已挂载但返回值异常或属性访问/方法调用抛错时按 Fail-Closed 降级为 `'incognito'`。
 */
export function readMemorySessionLens(ctx: OptionalServiceLookup | undefined, sessionId: string): CompanionMemoryLens {
  if (ctx === undefined) return 'full'
  let service: ReturnType<typeof readMemoryContextService>
  try {
    service = readMemoryContextService(ctx)
  } catch (lookupError: unknown) {
    logCompanionLensDebug(ctx, 'companion: avenloMemoryContext lookup degraded to full: %s', lookupError)
    return 'full'
  }
  if (service === undefined) return 'full'
  try {
    if (typeof service.getSessionLens !== 'function') return 'full'
    const lens: unknown = service.getSessionLens(sessionId)
    return lens === 'incognito' || lens === 'workspace' || lens === 'full' ? lens : 'incognito'
  } catch (lensError: unknown) {
    logCompanionLensDebug(ctx, 'companion: getSessionLens threw, failing closed to incognito: %s', lensError)
    return 'incognito'
  }
}

export function isAbortSignalLike(value: unknown): value is AbortSignal {
  return typeof value === 'object' && value !== null && 'aborted' in value && typeof value.aborted === 'boolean'
}

export function resolveDualSessionSignalArgs(
  first: unknown,
  second: unknown,
  fallback: AbortSignal | undefined,
): { readonly sessionId?: string; readonly signal: AbortSignal } {
  const signal = isAbortSignalLike(second)
    ? second
    : isAbortSignalLike(first)
      ? first
      : (fallback ?? new AbortController().signal)
  const sessionId = typeof first === 'string' && first.trim().length > 0
    ? first.trim()
    : typeof second === 'string' && second.trim().length > 0
      ? second.trim()
      : undefined
  return { signal, ...pickDefined({ sessionId }) }
}

export function listLiveRootAgents(ctx: Context | undefined): Agent[] {
  const agents = ctx?.get('agents')
  if (agents === undefined) return []
  return agents.list().filter(candidate =>
    agents.get(candidate.id) === candidate
    && candidate.session.header.origin !== 'subagent'
    && candidate.session.header.parentSession === undefined,
  )
}

export function isLiveRootAgent(ctx: Context | undefined, agent: Agent | undefined): agent is Agent {
  const agents = ctx?.get('agents')
  return agent !== undefined
    && agents?.get(agent.id) === agent
    && agent.session.header.origin !== 'subagent'
    && agent.session.header.parentSession === undefined
}

export function findIdleRootAgent(ctx: Context | undefined): Agent | undefined {
  return listLiveRootAgents(ctx).find(candidate =>
    candidate.status === 'idle'
    && readMemorySessionLens(ctx, candidate.session.id) !== 'incognito')
}

export function verifiedPetTextForEvent(agent: Agent, event: SessionEvent): string | undefined {
  if (event.type !== 'user/message') return undefined
  const sourceKind: string = event.data.source.kind
  if (sourceKind !== 'avenlo-pet') return undefined
  if ('principal' in event.data.source && event.data.source.principal !== undefined) return undefined
  const messageId = typeof event.data.id === 'string' && event.data.id.length > 0 ? String(event.data.id) : undefined
  if (messageId === undefined) return undefined
  const verified = agent.ctx.get('avenloPetPresence')?.verifiedPetTextForMessage?.(agent.session.id, messageId)?.trim()
  return verified !== undefined && verified.length > 0 ? verified : undefined
}

export function verifiedVoiceTextForEvent(agent: Agent, event: SessionEvent): string | undefined {
  if (event.type !== 'user/message') return undefined
  const sourceKind: string = event.data.source.kind
  if (sourceKind !== 'avenlo-voice') return undefined
  const messageId = typeof event.data.id === 'string' && event.data.id.length > 0 ? String(event.data.id) : undefined
  if (messageId === undefined) return undefined
  const verified = agent.ctx.get('avenloVoicePresence')?.verifiedAsrTextForMessage?.(agent.session.id, messageId)?.trim()
  return verified !== undefined && verified.length > 0 ? verified : undefined
}

export function registerAgentToolOrFallback(
  owner: Context,
  agent: Agent,
  definition: ToolDefinition,
  keywords: readonly string[],
): () => void {
  const deferral = readToolDeferralService(owner)
  if (deferral !== undefined) {
    const disposer: unknown = deferral.registerAgentTool(agent, definition, { category: 'companion', keywords })
    if (typeof disposer === 'function') {
      return () => { (disposer as () => void)() }
    }
    return () => {}
  }
  return owner.tools.register(definition)
}

export function isTimestampMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && Number.isFinite(new Date(value).getTime())
}

const TZ_QUALIFIED_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-](\d{2}):?(\d{2}))$/iu

/** 到期时间戳字段的统一格式示例说明，供工具 schema 与参数报错复用。 */
export const DUE_AT_FORMAT_EXAMPLE = 'Unix 毫秒数字（如 1763114400000）或带时区的 ISO-8601 字符串（如 "2026-12-25T23:00:00+08:00" 或 "2026-12-25T15:00:00Z"；不接受无时区日期/时间）'

/**
 * 解析到期时刻为非负 Unix 毫秒：支持有限非负数字与带时区偏移或 `Z` 的 ISO-8601 字符串，
 * 严格拒绝无时区日期/时间、非法公历日期或越界时区偏移（返回 `null`）。
 */
export function parseDueAtMs(value: unknown): number | null {
  if (typeof value === 'number') {
    return isTimestampMs(value) ? Math.trunc(value) : null
  }
  if (typeof value !== 'string') return null
  const match = TZ_QUALIFIED_ISO_RE.exec(value.trim())
  if (match === null) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = match[6] === undefined ? 0 : Number(match[6])
  const fraction = match[7] === undefined ? 0 : Number(match[7].slice(0, 3).padEnd(3, '0'))
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null
  }
  const probe = new Date(Date.UTC(year, month - 1, day))
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
    return null
  }
  const tz = match[8] ?? ''
  let offsetMinutes = 0
  if (tz.toUpperCase() !== 'Z') {
    const offHour = Number(match[9])
    const offMin = Number(match[10])
    if (offHour > 23 || offMin > 59) return null
    offsetMinutes = (tz.startsWith('-') ? -1 : 1) * (offHour * 60 + offMin)
  }
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second, fraction) - offsetMinutes * 60_000
  return isTimestampMs(utcMs) ? utcMs : null
}

export function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

export function collectLifeCommandTexts(command: LifeCommand): string[] {
  switch (command.kind) {
    case 'diary':
    case 'diary-edit':
      return command.moodLabel === undefined ? [command.text] : [command.text, command.moodLabel]
    case 'review':
    case 'promise':
      return [command.text]
    case 'schedule':
      return [command.note, ...(command.blocks ?? []).map(block => block.text)]
    case 'dayplan':
      return [
        command.title, command.mood,
        ...(command.dayType === undefined ? [] : [command.dayType]),
        ...(command.hint === undefined ? [] : [command.hint]),
        ...command.items.flatMap(item => [item.activity, item.location, item.detail, item.with]),
      ]
    case 'settings':
    case 'promise-status':
    case 'promise-remove':
      return []
  }
}

/** 后台静默模型生成与探测的默认单次超时上限（45 秒）。 */
export const DEFAULT_SILENT_GENERATION_TIMEOUT_MS = 45_000

/**
 * 解析并规范化正整数毫秒超时值；非法或非正数时回退到默认值。
 * @param candidate - 可选调用方自定义超时毫秒数。
 * @param fallback - 合法默认毫秒数。
 * @returns 不少于 `1` 毫秒的整数超时值。
 */
export function resolvePositiveTimeoutMs(candidate: number | undefined, fallback: number): number {
  if (candidate === undefined || !Number.isFinite(candidate) || candidate <= 0) {
    return fallback
  }
  return Math.max(1, Math.trunc(candidate))
}

/**
 * 使任意异步操作与指定取消/超时信号竞争结算，信号触发时立即拒绝而不泄露监听器或未捕获拒绝。
 * @param promise - 待执行的目标异步操作。
 * @param signal - 触发即拒绝的边界信号（如 `AbortSignal.timeout` 或销毁信号）。
 * @param fallbackMessage - 信号未附带错误原因时的兜底错误消息。
 * @returns 原异步操作的成功值。
 */
export async function raceAbortSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  fallbackMessage = 'companion: operation timed out',
): Promise<T> {
  const toReasonError = (): Error => {
    const reason: unknown = signal.reason
    if (reason instanceof Error) return reason
    return new Error(typeof reason === 'string' && reason.length > 0 ? reason : fallbackMessage)
  }
  if (signal.aborted) {
    void promise.catch((error: unknown) => {
      console.warn('[avenlo-companion] aborted promise settled:', error instanceof Error ? error.name : error)
    })
    throw toReasonError()
  }
  return await new Promise<T>((resolve, reject) => {
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      reject(toReasonError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}

/**
 * 在有界时间窗口内等待收尾任务，超时后立即解绑定时器并返回，绝不阻塞卸载流程。
 * @param promise - 待等待的收尾 Promise。
 * @param timeoutMs - 最长等待毫秒数。
 */
export async function awaitWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  const boundedMs = resolvePositiveTimeoutMs(timeoutMs, 1)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, boundedMs)
        timer.unref()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
