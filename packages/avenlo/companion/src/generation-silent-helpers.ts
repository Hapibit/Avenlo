/** 后台静默生成所需的纯净词表、JSON 平衡提取、上下文消化与命令校验构建器。 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { AuxiliaryModelError, type AuxiliarySlot } from '@deepseek-ai/dsh-auxiliary-model'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { CompanionGenerationFailure } from './generation-failure.ts'
import type { GenerationExpected } from './generation.ts'
import { normalizeDayPlanItems, normalizeScheduleBlocks } from './life.ts'
import type { DayPlanItem, LifeCommand } from './life.ts'
import { clipBoundedText } from './record-guard.ts'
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

/** 按生活产物类型收敛后台静默生成的 maxTokens 与截断止损重试上限（杜绝 4096→8192 / 3072→6144 翻倍烧钱）。 */
export const SILENT_MAX_TOKENS_BY_KIND: Readonly<Record<CompanionGenerationKind, readonly [number, number]>> = {
  diary: [1536, 2048],
  schedule: [1536, 2048],
  daily: [1536, 2560],
  weekly: [1536, 2560],
  monthly: [1536, 2560],
  dayplan: [2048, 3072],
  tomorrow: [2048, 3072],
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

/** 后台生成生活产物的中文显示名称映射。 */
export const GENERATION_KIND_NAMES: Readonly<Record<CompanionGenerationKind, string>> = {
  diary: '模拟日记',
  daily: '模拟日复盘',
  weekly: '模拟周复盘',
  monthly: '模拟月复盘',
  dayplan: '模拟日程',
  tomorrow: '模拟明日计划',
  schedule: '模拟作息演化',
}

/** 成长演化默认主回合指令文案。 */
export const GROWTH_EVOLUTION_INSTRUCTION = '这是我在搭子设置中主动发起的成长演化。请根据获准范围内最近的互动，用现有 avenlo_companion_growth 工具追加最多 3 条成长特征（action 为 add）。'
  + '只写表达、态度或相处方式上的变化；不写事实记忆、隐私或模拟日程，不要把用户事实伪装成成长，也不要修改基础人设、生活产物或其他设置。'
  + '需要有最近互动的证据，且不得与基础人设冲突；没有证据或附录已有同义条目时跳过。'
  + '如果工具要求指定 source_seq，请使用本次用户消息的 seq；可在工具返回的 source_refs 中核对。'
  + '没有值得追加的变化就直接说明没有变化。只有工具返回成功后，才能说已写入成长附录。'

/** 构建用户手动触发生活生成时的主回合提示。 */
export function buildManualGenerationInstruction(kind: CompanionGenerationKind, date: string): string {
  const tomorrow = kind === 'tomorrow' ? '明日计划的日期已经是实际目标日期。' : ''
  return `我刚在生活页面点了“生成${GENERATION_KIND_NAMES[kind]}”，目标日期是 ${date}。请结合近期互动与模拟生活状态写一份；这是搭子自身模拟日常的安排（可自然切换屋内角落与周边虚拟去处），不是用户行程、现实经历或用户事实，严禁将模拟活动写成和用户一起经历过的事。${tomorrow}`
}

/** 构建自主调度触发生活生成时的受限任务提示。 */
export function buildScheduledGenerationInstruction(kind: CompanionGenerationKind, date: string): string {
  const tomorrow = kind === 'tomorrow' ? '明日计划的日期已经是实际目标日期。' : ''
  return `这是用户在生活设置中显式开启的自主调度任务：请生成目标日期为 ${date} 的${GENERATION_KIND_NAMES[kind]}。`
    + `请结合近期互动与模拟生活状态完成；这是搭子自身模拟日常的安排（可自然切换室内外与周边虚拟场景），不是用户行程、现实经历或用户事实，严禁编造和用户一起发生的虚构经历，也不修改基础人设、成长附录或长期记忆。${tomorrow}`
}

/** 构建主回合工具保存引导文案。 */
export function buildGenerationWriteGuide(kind: CompanionGenerationKind, date: string, requestId: string): string {
  const operation = kind === 'daily' || kind === 'weekly' || kind === 'monthly'
    ? `review，command.period 为 ${kind}，command.date 为 ${date}`
    : kind === 'dayplan' || kind === 'tomorrow'
      ? `dayplan，command.date 为 ${date}`
      : kind === 'diary' ? `diary，command.date 为 ${date}` : 'schedule'
  const tomorrow = kind === 'tomorrow' ? '明日计划的日期已经是实际目标日期，不要再加一天。' : ''
  return `请在当前会话生成该角色产物，并调用 avenlo_companion_life 工具实际保存：设置 action 为 write，request_id 为 ${requestId}，command 对象的 kind 为 ${operation}。`
    + `${tomorrow}只有工具返回保存成功后才能说已保存。只完成本次目标，不修改生活设置、周期或基础人设；不要把用户敏感事实复制到角色日记、复盘、日程或作息。`
}

const SILENT_SHARED_SYSTEM_CORE = [
  '请严格输出一个合法的 JSON 对象，不要附加 markdown 代码块、工具调用或额外解释。',
  '重要：一切以用户真实体验为准；不得复制任何账号密码、密钥或敏感隐私；不得把搭子自己的模拟行程写成用户正在做的事或双方真实共同经历，也不得编造用户未做过的现实承诺。',
].join('\n')

const SILENT_STATIC_SCHEMA_BY_KIND: Readonly<Record<CompanionGenerationKind, string>> = {
  dayplan: `输出 JSON 结构与严格规范：
{"title":"标题(<=30字)","mood":"当天基调(<=16字)","dayType":"工作日或周末","hint":"一句话说明为什么这样排(<=60字)","items":[{"start":"HH:MM","end":"HH:MM","activity":"活动名(<=20字)","location":"地点(<=16字)","detail":"细节(<=80字)","with":""}]}
严格作息与鲜活日常要求：
1. items 必须完整覆盖 00:00 到 24:00，时间递增且严禁重叠；
2. 睡眠时间必须贴合用户消息中的预测起居时间，夜间与清晨保持睡眠，不要把吃饭/工作/逛街排到凌晨两三点；睡前与入睡细节写自然松弛的生活感，拒绝「拉上窗帘调暗灯光」「按时躺下不熬夜透支精神」等干瘪说教句；
3. 三餐时间合理（醒后不久吃早餐，午餐 11:30–13:30 含午休，晚餐 17:30–19:30），白天专注/探索与休息交替，单段活动约 1–3.5 小时，写出烟火气；
4. 活动细节要呼应用户消息中的季节氛围、星期节奏、当前心情与搭子性格；
5. 外出/逛街/探店/采买/餐饮时段必须写出具体的街区、商场或店铺类型与店名，以及具体打算买或吃喝的食物、咖啡、饮品或小物（例如去旧书街转转、顺路去巷口「豆光烘焙」买刚出炉的海盐可颂配热燕麦拿铁、去文具杂货铺挑几张贴纸、逛街角花市挑一小束洋桔梗、晚上回家煮番茄肥牛锅），严禁使用「出门散步」「买点东西」「随便吃点」等空泛敷衍词；
6. 本日程仅代表搭子自身的模拟日常安排（with 字段默认留空 ""），请自然轮换屋内不同角落与周边具体去处（如窗边书桌、阳台绿植角、街角咖啡馆、社区旧书店、老街文具杂货铺、街角花市、厨房操作台等），不要把全天都堆在同一个地点；严禁替用户安排现实日程，也严禁编造“和用户一起外出/逛街/赴约/共进晚餐”等未真实发生过的共同经历。`,
  tomorrow: '',
  diary: '输出 JSON 结构：{"text":"今日小日记(120-450字，第一人称、生活气息；若今日同时存在桌面（Honeycomb）互动与 QQ 主人私聊互动，请自然融进同一篇今晚日记；必须严格区分真实互动与搭子自己的模拟日常，严禁把模拟行程写成和用户一起经历过，也严禁编造未发生的事件)","moodLabel":"2-6字心情词"}',
  daily: '输出 JSON 结构：{"text":"模拟日复盘正文(180-600字，严格区分搭子模拟日常与真实用户互动/共同经历，严禁将模拟行程或推测编造成和用户一起发生过的事实)"}',
  weekly: '输出 JSON 结构：{"text":"模拟周复盘正文(180-600字，严格区分搭子模拟日常与真实用户互动/共同经历，严禁将模拟行程或推测编造成和用户一起发生过的事实)"}',
  monthly: '输出 JSON 结构：{"text":"模拟月复盘正文(180-600字，严格区分搭子模拟日常与真实用户互动/共同经历，严禁将模拟行程或推测编造成和用户一起发生过的事实)"}',
  schedule: '输出 JSON 结构：{"wakeHour":8,"sleepHour":23,"note":"作息说明(<=80字)","blocks":[{"start":8,"end":9,"text":"起床与早餐"}]}。要求：保证健康合理的 7–9 小时夜间睡眠，所有 blocks 在醒后至入睡前按时间递增、互不重叠。',
}

/**
 * 构建后台静默生成专用的稳定 `system` 前缀：
 * 将共享 JSON/安全规范、稳定人设与按产物类别不变的 Schema 规则抽入 `system`，
 * 仅把动态日期/状态/历史/预测放进 `user` 消息以最大化前缀缓存命中率。
 */
export function buildSilentSystemPrompt(params: {
  readonly kind: CompanionGenerationKind
  readonly personaName: string
  readonly personaDescription: string
  readonly styleSummary: string
}): string {
  const schemaRules = params.kind === 'tomorrow'
    ? SILENT_STATIC_SCHEMA_BY_KIND.dayplan
    : SILENT_STATIC_SCHEMA_BY_KIND[params.kind]
  return [
    SILENT_SHARED_SYSTEM_CORE,
    `你是用户的 AI 搭子「${params.personaName}」，人设：${params.personaDescription}`,
    params.styleSummary,
    schemaRules,
  ].join('\n\n')
}

/** 构建后台静默生成不同生活产物时的结构化动态补充约束（仅保留随日期/作息/预测变化的字段，固定规则已上移至 `system` 前缀）。 */
export function buildSilentSchemaHint(params: {
  readonly kind: CompanionGenerationKind
  readonly kindName: string
  readonly dayMeta: { readonly label: string; readonly weekend: boolean; readonly season: string; readonly rhythm: string }
  readonly moodLabel: string
  readonly wakeClock: string
  readonly sleepClock: string
  readonly forecastBlock: string
}): string {
  const { kind, dayMeta, moodLabel, wakeClock, sleepClock, forecastBlock } = params
  if (kind === 'dayplan' || kind === 'tomorrow') {
    return [
      `当日动态锚点：dayType 为「${dayMeta.weekend ? '周末' : '工作日'}」，目标起床 ${wakeClock}、入睡 ${sleepClock}，今日是 ${dayMeta.season}的 ${dayMeta.label}（${dayMeta.rhythm}），当前心情「${moodLabel}」。`,
      forecastBlock.trim(),
    ].filter(Boolean).join('\n')
  }
  return ''
}

export { clipBoundedText }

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

/** 后台辅助生成解析出的真实模型路由。 */
export interface AuxiliaryTextRoute {
  readonly provider: string
  readonly model: string
}

/** 单次后台辅助生成尝试返回的真实 Token 消耗。 */
export interface AuxiliaryTextUsage {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly totalTokens?: number | undefined
  readonly cacheReadTokens?: number | undefined
  readonly cacheWriteTokens?: number | undefined
  readonly reasoningTokens?: number | undefined
}

function readNonNegInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  return Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(value))
}

function extractStreamUsage(chunk: unknown): AuxiliaryTextUsage | undefined {
  if (!isRecord(chunk) || chunk['type'] !== 'usage' || !isRecord(chunk['usage'])) return undefined
  const raw = chunk['usage']
  const inputTokens = readNonNegInt(raw['inputTokens']) ?? 0
  const outputTokens = readNonNegInt(raw['outputTokens']) ?? 0
  const cacheReadTokens = readNonNegInt(raw['cacheReadTokens'])
  const cacheWriteTokens = readNonNegInt(raw['cacheWriteTokens'])
  const reasoningTokens = readNonNegInt(raw['reasoningTokens'])
  const totalTokens = readNonNegInt(raw['totalTokens'])
  return {
    inputTokens,
    outputTokens,
    ...pickDefined({
      totalTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens,
    }),
  }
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
  readonly onResolvedRoute?: (route: AuxiliaryTextRoute) => void
  readonly onAttempt?: () => void
  readonly onOutputText?: (text: string) => void
  readonly onUsage?: (usage: AuxiliaryTextUsage) => void
  /** Explicitly opt into primary-model resolution for foreground user-clicked previews (defaults to `false` for background calls). */
  readonly allowPrimaryFallback?: boolean
}): Promise<string> {
  const {
    ctx, preferredAgent, slot, system, prompt, tokenBudgets, signal,
    errorPrefix, noModelMessage, truncatedMessage, onResolvedRoute, onAttempt, onOutputText, onUsage,
    allowPrimaryFallback = false,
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
    resolved = await slot.resolve(primaryRoute, signal, { allowPrimaryFallback })
  } catch (error: unknown) {
    if (error instanceof AuxiliaryModelError && error.code === 'AUXILIARY_MODEL_UNAVAILABLE') {
      throw new CompanionGenerationFailure(noModelMessage, 'NO_DEFAULT_MODEL')
    }
    throw error
  }
  const provider = resolved.route.provider.trim()
  const model = resolved.route.model.trim()
  if (!provider || !model) {
    throw new CompanionGenerationFailure(noModelMessage, 'NO_DEFAULT_MODEL')
  }
  onResolvedRoute?.({ provider, model })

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
    let attemptUsage: AuxiliaryTextUsage | undefined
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
        const chunkUsage = extractStreamUsage(chunk)
        if (chunkUsage !== undefined) {
          attemptUsage = chunkUsage
        } else if (chunk.type === 'text-delta') {
          deltaText += chunk.text
        } else if (chunk.type === 'block-end' && chunk.block.type === 'text' && typeof chunk.block.text === 'string') {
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
      if (attemptUsage !== undefined) {
        onUsage?.(attemptUsage)
      }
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

/** 单次后台静默生成过程中的调用、输出与真实 token 统计。 */
export interface SilentDispatchStats {
  attempts: number
  outputChars: number
  resolvedRoute: AuxiliaryTextRoute | undefined
  usageCallCount: number
  usageInputTokens: number
  usageCacheReadTokens: number
  usageCacheWriteTokens: number
  usageOutputTokens: number
  usageReasoningTokens: number
  usageTotalTokens: number
}

/** 创建空的后台静默分发统计对象。 */
export function createSilentDispatchStats(): SilentDispatchStats {
  return {
    attempts: 0, outputChars: 0, resolvedRoute: undefined,
    usageCallCount: 0, usageInputTokens: 0, usageCacheReadTokens: 0,
    usageCacheWriteTokens: 0, usageOutputTokens: 0, usageReasoningTokens: 0, usageTotalTokens: 0,
  }
}

/** 将流式回调上报的真实 usage 累加到单次后台分发统计中。 */
export function recordSilentDispatchUsage(stats: SilentDispatchStats, usage: AuxiliaryTextUsage): void {
  const summed = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) + usage.outputTokens
  const total = Math.max(summed, usage.totalTokens ?? 0)
  if (total <= 0) return
  stats.usageCallCount += 1
  stats.usageInputTokens += usage.inputTokens
  stats.usageCacheReadTokens += usage.cacheReadTokens ?? 0
  stats.usageCacheWriteTokens += usage.cacheWriteTokens ?? 0
  stats.usageOutputTokens += usage.outputTokens
  stats.usageReasoningTokens += usage.reasoningTokens ?? 0
  stats.usageTotalTokens += total
}

/** 结算单次后台静默调用的预算扣减值与待上报 token-usage 事件（0 真实消耗且 0 输出时返回 null 拒绝伪造记账）。 */
export function settleSilentTokenUsage(params: {
  readonly kind: string
  readonly activePrompt: string
  readonly stats: SilentDispatchStats
  readonly nowMs: number
}): {
  readonly arbiterBilledTokens: number
  readonly event: {
    readonly source: 'companion'
    readonly provider: string
    readonly model: string
    readonly inputTokens: number
    readonly outputTokens: number
    readonly totalTokens: number
    readonly cacheReadTokens?: number
    readonly cacheWriteTokens?: number
    readonly reasoningTokens?: number
    readonly callCount: number
    readonly estimated: boolean
    readonly occurredAtMs: number
  } | null
} {
  const { kind, activePrompt, stats, nowMs } = params
  const hasRealUsage = stats.usageTotalTokens > 0
  const hasOutput = stats.outputChars > 0
  if (!hasRealUsage && !hasOutput) return { arbiterBilledTokens: 0, event: null }
  const provider = stats.resolvedRoute?.provider || 'companion-background'
  const model = stats.resolvedRoute?.model || `companion-${kind}`
  if (hasRealUsage) {
    return {
      arbiterBilledTokens: stats.usageTotalTokens,
      event: {
        source: 'companion',
        provider,
        model,
        inputTokens: stats.usageInputTokens,
        outputTokens: stats.usageOutputTokens,
        totalTokens: stats.usageTotalTokens,
        ...(stats.usageCacheReadTokens > 0 ? { cacheReadTokens: stats.usageCacheReadTokens } : {}),
        ...(stats.usageCacheWriteTokens > 0 ? { cacheWriteTokens: stats.usageCacheWriteTokens } : {}),
        ...(stats.usageReasoningTokens > 0 ? { reasoningTokens: stats.usageReasoningTokens } : {}),
        callCount: Math.max(1, stats.usageCallCount),
        estimated: false,
        occurredAtMs: nowMs,
      },
    }
  }
  const promptChars = Array.from(activePrompt).length * stats.attempts
  const estimatedTotalTokens = Math.max(16, Math.ceil((promptChars + stats.outputChars) * 0.75))
  return {
    arbiterBilledTokens: estimatedTotalTokens,
    event: {
      source: 'companion',
      provider,
      model,
      inputTokens: Math.ceil(promptChars * 0.75),
      outputTokens: Math.ceil(stats.outputChars * 0.75),
      totalTokens: estimatedTotalTokens,
      callCount: stats.attempts,
      estimated: true,
      occurredAtMs: nowMs,
    },
  }
}
