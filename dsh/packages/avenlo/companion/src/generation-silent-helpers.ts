/** 后台静默生成所需的纯净词表、JSON 平衡提取、上下文消化与命令校验构建器。 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { AuxiliaryModelError, type AuxiliarySlot } from '@deepseek-ai/dsh-auxiliary-model'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { CompanionGenerationFailure, type GenerationExpected } from './generation.ts'
import { normalizeDayPlanItems, normalizeScheduleBlocks } from './life.ts'
import type { DayPlanItem, LifeCommand } from './life.ts'
import {
  readDefaultModelSelectionService,
  readLlmService,
  readMemoryDigestService,
} from './service-contracts.ts'
import { isRecord, parseClockMinutes, pickDefined } from './shared.ts'
import type { CompanionGenerationKind } from './types.ts'

/** 按生活产物类型分级配置后台辅助生成的预估输出 Token 上限（<= 2048）。 */
export const EPHEMERAL_MAX_TOKENS_BY_KIND: Readonly<Record<CompanionGenerationKind, number>> = {
  diary: 1024,
  daily: 1280,
  weekly: 1536,
  monthly: 1536,
  schedule: 1024,
  dayplan: 2048,
  tomorrow: 2048,
}

const DIGEST_HORIZON_BY_KIND: Readonly<Record<CompanionGenerationKind, { readonly maxItems: number; readonly windowDays: number }>> = {
  diary: { maxItems: 6, windowDays: 7 },
  daily: { maxItems: 6, windowDays: 7 },
  dayplan: { maxItems: 6, windowDays: 7 },
  tomorrow: { maxItems: 6, windowDays: 7 },
  schedule: { maxItems: 6, windowDays: 7 },
  weekly: { maxItems: 10, windowDays: 14 },
  monthly: { maxItems: 12, windowDays: 30 },
}

/**
 * 按产物周期窗口读取可选的真实记忆摘要条目。
 * @param ctx - 所属 Host 上下文。
 * @param now - 当前 Unix 毫秒时间戳。
 * @param kind - 目标静默生成类别。
 * @returns 已裁剪的有界记忆摘要列表。
 */
export function readOptionalMemoryDigest(ctx: Context, now: number, kind: CompanionGenerationKind): readonly string[] {
  const service = readMemoryDigestService(ctx)
  if (service === undefined) return []
  const horizon = DIGEST_HORIZON_BY_KIND[kind]
  try {
    const raw: unknown = service.getPetDigest(now, horizon)
    if (!Array.isArray(raw)) return []
    const items: string[] = []
    const rawList: readonly unknown[] = raw
    for (const item of rawList) {
      if (typeof item === 'object' && item !== null && 'summary' in item) {
        const summaryVal: unknown = item.summary
        if (typeof summaryVal === 'string') {
          const clean = summaryVal.trim()
          if (clean.length > 0) items.push(clean)
        }
      }
      if (items.length >= horizon.maxItems) break
    }
    return items
  } catch (error: unknown) {
    ctx.logger.debug('companion: optional memory digest probe skipped: %s', error)
    return []
  }
}

const SEASONS = ['冬季', '春季', '夏季', '秋季'] as const
const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const
const WEEKDAY_RHYTHMS: Readonly<Record<number, string>> = {
  0: '周日慢节奏蓄力与整理',
  1: '周一重启节拍与规划起步',
  3: '周中换个场景轻快调剂',
  5: '周五收尾归档与迎向周末',
  6: '周六自由探索与街区漫游',
}

/**
 * 根据公历日期计算中文星期、是否周末、季节与节奏描述。
 * @param date - 公历日期 `YYYY-MM-DD`。
 * @returns 日历氛围元数据。
 */
export function weekdayLabel(
  date: string,
): { readonly label: string; readonly weekend: boolean; readonly season: string; readonly rhythm: string } {
  const parsed = new Date(`${date}T12:00:00Z`)
  const day = parsed.getUTCDay()
  const month = parsed.getUTCMonth() + 1
  return {
    label: WEEKDAY_NAMES[day] ?? '平时',
    weekend: day === 0 || day === 6,
    season: SEASONS[Math.floor((month % 12) / 3)] ?? '冬季',
    rhythm: WEEKDAY_RHYTHMS[day] ?? '工作日专注推进与适度放松',
  }
}

function extractFirstBalancedJsonObject(raw: string): string | undefined {
  const start = raw.indexOf('{')
  if (start < 0) return undefined
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < raw.length; i++) {
    const ch = raw[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === '{') {
      depth += 1
    } else if (ch === '}') {
      depth -= 1
      if (depth === 0) return raw.slice(start, i + 1)
    }
  }
  return undefined
}

/**
 * 从可能含代码围栏或尾随解释的文本中提取并解析首个平衡 JSON 对象。
 * @param raw - 模型原始输出文本。
 * @returns 解析后的键值对象；结构非法或无完整 JSON 时抛出错误。
 */
export function extractJsonObject(raw: string): Record<string, unknown> {
  const stripped = raw.replace(/^```(?:json)?\s*/iu, '').replace(/\s*```\s*$/u, '').trim()
  const candidate = extractFirstBalancedJsonObject(stripped)
  if (candidate === undefined) {
    throw new Error('companion: 模型未返回有效 JSON 内容，请稍后重试。')
  }
  const parsed: unknown = JSON.parse(candidate)
  if (!isRecord(parsed)) {
    throw new Error('companion: 模型返回结构不是 JSON 对象。')
  }
  return parsed
}

/**
 * 裁剪未知值为去除首尾空白且按码点限制长度的字符串。
 * @param value - 原始输入值。
 * @param maxChars - 最大 Unicode 码点数。
 * @param fallback - 输入非字符串或为空时的默认值。
 * @returns 安全裁剪后的文本。
 */
export function clipBoundedText(value: unknown, maxChars: number, fallback = ''): string {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  if (!trimmed) return fallback
  return Array.from(trimmed).slice(0, maxChars).join('')
}

/**
 * 将结构化模型输出验证并规范化为可持久化的 {@link LifeCommand}。
 * @param kind - 目标生成产物类别。
 * @param date - 目标公历日期。
 * @param parsed - 已解析的 JSON 对象。
 * @param expected - 乐观锁基线快照。
 * @returns 严格校验且截断安全的写入命令。
 */
export function buildSilentLifeCommand(
  kind: CompanionGenerationKind,
  date: string,
  parsed: Record<string, unknown>,
  expected: GenerationExpected,
  options: { readonly defaultHint?: string | undefined } = {},
): LifeCommand {
  if (kind === 'dayplan' || kind === 'tomorrow') {
    const rawItems = Array.isArray(parsed['items']) ? parsed['items'] : []
    const candidateItems: DayPlanItem[] = []
    for (const row of rawItems) {
      if (!isRecord(row)) continue
      const start = typeof row['start'] === 'string' ? row['start'].trim() : ''
      const end = typeof row['end'] === 'string' ? row['end'].trim() : ''
      const startMinutes = parseClockMinutes(start, false)
      const endMinutes = parseClockMinutes(end, true)
      const activity = clipBoundedText(row['activity'], 40)
      if (startMinutes === null || endMinutes === null || endMinutes <= startMinutes || !activity) continue
      candidateItems.push({
        start,
        end,
        activity,
        location: clipBoundedText(row['location'], 40, '虚拟小屋'),
        detail: clipBoundedText(row['detail'], 160),
        with: clipBoundedText(row['with'], 40),
      })
    }
    const items = normalizeDayPlanItems(candidateItems)
    const fallbackHint = clipBoundedText(options.defaultHint, 120, '随状态和约定自然更新')
    const rawHint = clipBoundedText(parsed['hint'], 120)
    const hint = !rawHint || rawHint === '随状态和约定自然更新' ? fallbackHint : rawHint
    return {
      kind: 'dayplan',
      date,
      title: clipBoundedText(parsed['title'], 80, `${date} 的日常`),
      mood: clipBoundedText(parsed['mood'], 40, '温和'),
      dayType: clipBoundedText(parsed['dayType'], 40, weekdayLabel(date).weekend ? '周末' : '工作日'),
      hint,
      items,
      ...pickDefined({ expected: expected.kind === 'dayplan' && expected.value !== null ? expected.value : undefined }),
    }
  }
  if (kind === 'diary') {
    const text = clipBoundedText(parsed['text'], 1800)
    if (!text) throw new Error('companion: 生成的日记内容为空。')
    const rawMood = typeof parsed['moodLabel'] === 'string' && parsed['moodLabel'].trim().length > 0
      ? clipBoundedText(parsed['moodLabel'], 60)
      : undefined
    return { kind: 'diary', date, text, ...pickDefined({ moodLabel: rawMood }) }
  }
  if (kind === 'daily' || kind === 'weekly' || kind === 'monthly') {
    const text = clipBoundedText(parsed['text'], 3800)
    if (!text) throw new Error('companion: 生成的复盘内容为空。')
    return { kind: 'review', period: kind, date, text }
  }
  const wakeHour = typeof parsed['wakeHour'] === 'number' && Number.isFinite(parsed['wakeHour'])
    ? Math.max(0, Math.min(23, Math.round(parsed['wakeHour'] * 2) / 2))
    : 8
  const sleepHour = typeof parsed['sleepHour'] === 'number' && Number.isFinite(parsed['sleepHour'])
    ? Math.max(0, Math.min(23, Math.round(parsed['sleepHour'] * 2) / 2))
    : 23
  const note = clipBoundedText(parsed['note'], 180, '顺着最近节奏调整的规律作息安排。')
  const rawBlocks = Array.isArray(parsed['blocks']) ? parsed['blocks'] : []
  const rawValidatedBlocks: { start: number; end: number; text: string }[] = []
  for (const row of rawBlocks) {
    if (!isRecord(row)) continue
    const start = typeof row['start'] === 'number' && Number.isFinite(row['start']) ? row['start'] : NaN
    const end = typeof row['end'] === 'number' && Number.isFinite(row['end']) ? row['end'] : NaN
    const text = clipBoundedText(row['text'], 80)
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= 24 || end <= start || !text) {
      continue
    }
    if (end <= 24) {
      rawValidatedBlocks.push({ start, end, text })
    } else if (end <= 48) {
      rawValidatedBlocks.push({ start, end: 24, text })
      rawValidatedBlocks.push({ start: 0, end: end - 24, text })
    }
  }
  const blocks = normalizeScheduleBlocks(rawValidatedBlocks)
  return { kind: 'schedule', wakeHour, sleepHour, note, ...pickDefined({ blocks: blocks.length > 0 ? blocks : undefined }) }
}

/** 通过 0.4 `AuxiliaryModel` 槽位、`ctx.llm.prepareCall` 与单次 `prepared.stream` 执行一次可重试的后台文本生成（重试时重新 `prepareCall`）。 */
export async function runAuxiliaryTextCall(params: {
  readonly ctx: Context
  readonly preferredAgent?: Agent | undefined
  readonly slot: AuxiliarySlot
  readonly system: string
  readonly prompt: string
  readonly tokenBudgets: readonly number[]
  readonly signal: AbortSignal
  readonly errorPrefix: string
  readonly noModelMessage: string
  readonly truncatedMessage: string
  readonly onAttempt?: () => void
  readonly onOutputText?: (text: string) => void
}): Promise<string> {
  const {
    ctx, preferredAgent, slot, system, prompt, tokenBudgets, signal,
    errorPrefix, noModelMessage, truncatedMessage, onAttempt, onOutputText,
  } = params
  const llm = readLlmService(preferredAgent?.ctx) ?? readLlmService(ctx)
  if (llm === undefined || llm.available === false || typeof llm.prepareCall !== 'function') {
    throw new CompanionGenerationFailure(noModelMessage, 'NO_DEFAULT_MODEL')
  }
  const defaultModel = readDefaultModelSelectionService(preferredAgent?.ctx) ?? readDefaultModelSelectionService(ctx)
  const selection = defaultModel?.currentSelection()
  const primaryProvider = preferredAgent?.options.provider?.trim() || selection?.provider?.trim() || ''
  const primaryModel = preferredAgent?.options.model?.trim() || selection?.model?.trim() || ''
  const primaryRoute = primaryProvider && primaryModel
    ? { provider: primaryProvider, model: primaryModel }
    : undefined

  let resolved: Awaited<ReturnType<AuxiliarySlot['resolve']>>
  try {
    resolved = await slot.resolve(primaryRoute, signal)
  } catch (error: unknown) {
    if (error instanceof AuxiliaryModelError && error.code === 'AUXILIARY_MODEL_UNAVAILABLE') {
      throw new CompanionGenerationFailure(noModelMessage, 'NO_DEFAULT_MODEL')
    }
    throw error
  }
  const { provider, model } = resolved.route
  if (!provider || !model) {
    throw new CompanionGenerationFailure(noModelMessage, 'NO_DEFAULT_MODEL')
  }

  let rawText = ''
  for (const [attempt, budget] of tokenBudgets.entries()) {
    signal.throwIfAborted()
    let prepared: Awaited<ReturnType<NonNullable<typeof llm.prepareCall>>>
    try {
      prepared = await llm.prepareCall({ provider, model, maxTokens: budget }, signal, resolved.configure)
    } catch (error: unknown) {
      if (error instanceof LlmError && error.code === 'NO_ADAPTER') {
        throw new CompanionGenerationFailure(`${errorPrefix}（${error.message}）。`, 'NO_ADAPTER')
      }
      throw error
    }
    onAttempt?.()
    let deltaText = ''
    let endedText = ''
    let truncated = false
    const streamRequest = {
      ...prepared.config,
      system,
      messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: prompt }] }],
      signal,
    }
    let attemptText = ''
    try {
      for await (const chunk of prepared.stream(streamRequest)) {
        signal.throwIfAborted()
        if (chunk.type === 'text-delta') deltaText += chunk.text
        else if (chunk.type === 'block-end' && chunk.block.type === 'text' && typeof chunk.block.text === 'string') {
          endedText += chunk.block.text
        } else if (chunk.type === 'finish') {
          if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') {
            const failureCode = typeof chunk.reason.failure?.code === 'string' ? chunk.reason.failure.code.trim() : ''
            const failureMessage = typeof chunk.reason.failure?.message === 'string' ? chunk.reason.failure.message.trim() : ''
            const detail = failureMessage || failureCode || chunk.reason.kind
            throw new CompanionGenerationFailure(`${errorPrefix}（${detail}）。`, failureCode || undefined)
          }
          if (chunk.reason.kind === 'max-tokens') truncated = true
        }
      }
    } finally {
      attemptText = (deltaText.trim().length > 0 ? deltaText : endedText).trim()
      onOutputText?.(attemptText)
    }
    if (truncated) {
      if (attempt + 1 < tokenBudgets.length) continue
      throw new CompanionGenerationFailure(truncatedMessage, 'MAX_TOKENS_TRUNCATED')
    }
    rawText = attemptText
    break
  }
  signal.throwIfAborted()
  return rawText
}
