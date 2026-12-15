/** 用户在原根会话发起角色生成的 Host 授权桥。 */
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ConfigureCall, LlmCallControls, LlmResolvedModelInfo, ReasoningEffortId, UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { lifeReadAnchor, projectBodyForModel, projectLifeForModel, renderTaskContexts, resolveLifeRange } from './context.ts'
import type { LifeReadQuery, TaskContextRequest, TaskContextView } from './context.ts'
import { calendarDate, normalizeDayPlanItems, normalizeScheduleBlocks, periodKey } from './life.ts'
import type { DayPlan, DayPlanItem, DiaryEntry, HomeSchedule, LifeCommand, Review } from './life.ts'
import type { CompanionStore } from './store.ts'
import type { CompanionGenerationKind, GrowthEvolutionReceipt, GrowthEvolutionResult, GrowthEvolutionScope, GrowthId, GrowthRootOutcome } from './types.ts'

interface PlanRestriction {
  isRestricted(agent: Agent): unknown
}

function hasPlanRestriction(value: unknown): value is PlanRestriction {
  return typeof value === 'object' && value !== null && 'isRestricted' in value && typeof value.isRestricted === 'function'
}

const pickLowReasoningEffort: ConfigureCall = (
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
    if (match !== undefined) {
      return { ...controls, reasoningEffort: match }
    }
  }
  const first = ids[0]
  return first === undefined ? { ...controls } : { ...controls, reasoningEffort: first }
}

interface LlmStreamInput {
  system: string
  messages: readonly { role: 'user'; content: readonly { type: 'text'; text: string }[] }[]
  signal: AbortSignal
  [key: string]: unknown
}

type LlmStreamChunkLike =
  | { readonly type: 'text-delta'; readonly text: string }
  | { readonly type: 'block-end'; readonly block: { readonly type: string; readonly text?: string } }
  | {
    readonly type: 'finish'
    readonly reason: {
      readonly kind: string
      readonly failure?: { readonly code?: unknown; readonly message?: unknown }
    }
  }

interface LlmAvailabilityLike {
  readonly available?: unknown
  readonly hasAdapter?: (provider: string) => unknown
  readonly providerRetryPolicy?: (provider: string) => unknown
  readonly resolveModelInfo?: (provider: string, model: string, signal?: AbortSignal) => Promise<unknown>
  readonly prepareCall?: (
    options: { provider: string; model: string; maxTokens?: number },
    signal: AbortSignal,
    configure?: ConfigureCall,
  ) => Promise<{
    readonly config: Record<string, unknown>
    stream(input: LlmStreamInput): AsyncIterable<LlmStreamChunkLike>
    streamEphemeral?(input: LlmStreamInput): AsyncIterable<LlmStreamChunkLike>
  }>
}

interface DefaultModelSelectionLike {
  currentSelection(): { readonly provider?: string; readonly model?: string } | undefined
}

function readOptionalServiceValue(ctx: Context, name: string): unknown {
  const getter: unknown = Reflect.get(ctx, 'get')
  if (typeof getter !== 'function') return undefined
  return Reflect.apply(getter, ctx, [name])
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

function readOptionalMemoryDigest(ctx: Context, now: number, kind: CompanionGenerationKind): readonly string[] {
  const service = readOptionalServiceValue(ctx, 'avenloMemoryDigest')
  if (typeof service !== 'object' || service === null || !('getPetDigest' in service)) return []
  const fn: unknown = service.getPetDigest
  if (typeof fn !== 'function') return []
  const horizon = DIGEST_HORIZON_BY_KIND[kind]
  try {
    const raw: unknown = Reflect.apply(fn, service, [now, horizon])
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
  } catch {
    return []
  }
}

function weekdayLabel(
  date: string,
): { readonly label: string; readonly weekend: boolean; readonly season: string; readonly rhythm: string } {
  const parsed = new Date(`${date}T12:00:00Z`)
  const day = parsed.getUTCDay()
  const month = parsed.getUTCMonth() + 1
  const namesZh = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const
  const season = month >= 3 && month <= 5
    ? '春季'
    : month >= 6 && month <= 8
      ? '夏季'
      : month >= 9 && month <= 11
        ? '秋季'
        : '冬季'
  const rhythm = day === 0
    ? '周日慢节奏蓄力与整理'
    : day === 6
      ? '周六自由探索与街区漫游'
      : day === 1
        ? '周一重启节拍与规划起步'
        : day === 3
          ? '周中换个场景轻快调剂'
          : day === 5
            ? '周五收尾归档与迎向周末'
            : '工作日专注推进与适度放松'
  return {
    label: namesZh[day] ?? '平时',
    weekend: day === 0 || day === 6,
    season,
    rhythm,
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

function extractJsonObject(raw: string): Record<string, unknown> {
  const stripped = raw.replace(/^```(?:json)?\s*/iu, '').replace(/\s*```\s*$/u, '').trim()
  const candidate = extractFirstBalancedJsonObject(stripped)
  if (candidate === undefined) {
    throw new Error('companion: 模型未返回有效 JSON 内容，请稍后重试。')
  }
  const parsed: unknown = JSON.parse(candidate)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('companion: 模型返回结构不是 JSON 对象。')
  }
  return parsed as Record<string, unknown>
}

function clipBoundedText(value: unknown, maxChars: number, fallback = ''): string {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  if (!trimmed) return fallback
  return Array.from(trimmed).slice(0, maxChars).join('')
}

/** 结构化后端静默生成失败错误，携带可读消息与机器判别错误码。 */
export class CompanionGenerationFailure extends Error {
  /** 可选机器判别错误码。 */
  readonly code?: string
  constructor(message: string, code?: string) {
    super(message)
    this.name = 'CompanionGenerationFailure'
    if (code !== undefined) this.code = code
  }
}

function parseDayPlanMinute(value: string, allow24End: boolean): number | undefined {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim())
  if (match === null) return undefined
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (minutes > 59 || hours > 24 || (hours === 24 && (!allow24End || minutes !== 0))) return undefined
  return hours * 60 + minutes
}

function buildSilentLifeCommand(
  kind: CompanionGenerationKind,
  date: string,
  parsed: Record<string, unknown>,
  expected: GenerationExpected,
): LifeCommand {
  if (kind === 'dayplan' || kind === 'tomorrow') {
    const rawItems = Array.isArray(parsed['items']) ? parsed['items'] : []
    const candidateItems: DayPlanItem[] = []
    for (const row of rawItems) {
      if (typeof row !== 'object' || row === null || Array.isArray(row)) continue
      const item = row as Record<string, unknown>
      const start = typeof item['start'] === 'string' ? item['start'].trim() : ''
      const end = typeof item['end'] === 'string' ? item['end'].trim() : ''
      const startMinutes = parseDayPlanMinute(start, false)
      const endMinutes = parseDayPlanMinute(end, true)
      const activity = clipBoundedText(item['activity'], 40)
      if (startMinutes === undefined || endMinutes === undefined || endMinutes <= startMinutes || !activity) continue
      candidateItems.push({
        start,
        end,
        activity,
        location: clipBoundedText(item['location'], 40, '虚拟小屋'),
        detail: clipBoundedText(item['detail'], 160),
        with: clipBoundedText(item['with'], 40),
      })
    }
    const items = normalizeDayPlanItems(candidateItems)
    const existingPlan = expected.kind === 'dayplan' ? expected.value : null
    return {
      kind: 'dayplan',
      date,
      title: clipBoundedText(parsed['title'], 80, `${date} 的日常`),
      mood: clipBoundedText(parsed['mood'], 40, '温和'),
      dayType: clipBoundedText(parsed['dayType'], 40, weekdayLabel(date).weekend ? '周末' : '工作日'),
      hint: clipBoundedText(parsed['hint'], 120, '随状态和约定自然更新'),
      items,
      ...(existingPlan === null ? {} : { expected: existingPlan }),
    }
  }
  if (kind === 'diary') {
    const text = clipBoundedText(parsed['text'], 1800)
    if (!text) throw new Error('companion: 生成的日记内容为空。')
    return {
      kind: 'diary',
      date,
      text,
      ...(typeof parsed['moodLabel'] === 'string' && parsed['moodLabel'].trim().length > 0
        ? { moodLabel: clipBoundedText(parsed['moodLabel'], 60) }
        : {}),
    }
  }
  if (kind === 'daily' || kind === 'weekly' || kind === 'monthly') {
    const text = clipBoundedText(parsed['text'], 3800)
    if (!text) throw new Error('companion: 生成的复盘内容为空。')
    return {
      kind: 'review',
      period: kind,
      date,
      text,
    }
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
    if (typeof row !== 'object' || row === null || Array.isArray(row)) continue
    const block = row as Record<string, unknown>
    const start = typeof block['start'] === 'number' && Number.isFinite(block['start']) ? block['start'] : NaN
    const end = typeof block['end'] === 'number' && Number.isFinite(block['end']) ? block['end'] : NaN
    const text = clipBoundedText(block['text'], 80)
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
  return {
    kind: 'schedule',
    wakeHour,
    sleepHour,
    note,
    ...(blocks.length > 0 ? { blocks } : {}),
  }
}

function isLlmAvailabilityLike(value: unknown): value is LlmAvailabilityLike {
  return typeof value === 'object' && value !== null
}

/**
 * 检查目标根 Agent 当前是否具备可用的模型路由与无受限通道（非计划模式）。
 * @param ctx - 插件宿主上下文。
 * @param agent - 待核查的根 Agent。
 * @param signal - 可选异步查询取消信号。
 * @returns 模型与生成通道均可用时返回 true，否则返回 false。
 */
export async function isAgentModelAvailable(ctx: Context, agent: Agent, signal?: AbortSignal): Promise<boolean> {
  const plan: unknown = agent.ctx.get('planMode') ?? ctx.get('planMode')
  if (hasPlanRestriction(plan) && plan.isRestricted(agent) === true) return false
  const options: unknown = agent.options
  if (typeof options !== 'object' || options === null) return false
  const provider = 'provider' in options ? options.provider : undefined
  const model = 'model' in options ? options.model : undefined
  if (typeof provider !== 'string' || provider.trim().length === 0) return false
  if (typeof model !== 'string' || model.trim().length === 0) return false
  const llm: unknown = agent.ctx.get('llm') ?? ctx.get('llm')
  if (!isLlmAvailabilityLike(llm)) return false
  if (llm.available === false) return false
  if (typeof llm.hasAdapter === 'function' && llm.hasAdapter(provider) === false) {
    return false
  }
  if (typeof llm.providerRetryPolicy === 'function') {
    try {
      llm.providerRetryPolicy(provider)
    } catch {
      return false
    }
  }
  if (typeof llm.resolveModelInfo === 'function') {
    try {
      await llm.resolveModelInfo(provider, model, signal)
    } catch {
      return false
    }
  }
  return true
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** 用户点击触发的内部角色生成提示；不是用户原话，也不构成记忆写入授权。 */
    'avenlo-companion-generation': {
      kind: 'avenlo-companion-generation'
      requestId: string
      purpose: 'generation' | 'style-trial' | 'growth-evolution'
    }
  }
}

/**
 * 点击时目标产物的完整快照。存储必须在对应文件锁内重新读取目标并比较；
 * 缺失的作息按 defaultSchedule() 比较，其他缺失产物以 null 表示。
 */
export type GenerationExpected =
  | { kind: 'diary'; date: string; entries: DiaryEntry[] }
  | { kind: 'review'; period: Review['kind']; key: string; value: Review | null }
  | { kind: 'dayplan'; date: string; value: DayPlan | null }
  | { kind: 'schedule'; value: HomeSchedule }

/**
 * 单次自主调度角色生成的受限授权句柄；仅解锁指定目标与日期的生活覆写，绝不授予人设、成长或记忆写权限。
 */
export interface ScheduledGenerationTicket {
  readonly requestId: string
  readonly approvedOverwrite: true
  readonly expected: GenerationExpected
  readonly message: UserMessage
  readonly revoke: () => void
}

interface PendingBase {
  agent: Agent
  session: Agent['session']
  createdAt: number
  messageId: string
  message: UserMessage
  discardedAt?: number
  turn?: number
}

interface PendingGeneration extends PendingBase {
  purpose: 'generation'
  kind: CompanionGenerationKind
  date: string
  expected: GenerationExpected | undefined
  target: string
  authorization: 'available' | 'consumed' | 'expired'
  scheduled?: boolean
  committedNotified?: boolean
}

interface PendingGrowth extends PendingBase {
  purpose: 'growth-evolution'
  scope: GrowthEvolutionScope
  budget: { remaining: number }
  recorded: { id: GrowthId; source: string; sourceSeq: number; revision: number; retained: boolean }[]
  completion?: PromiseWithResolvers<GrowthTurnResult>
}
type PendingTask = PendingGeneration | PendingGrowth
type GrowthTurnResult = GrowthEvolutionResult & { receipt: GrowthEvolutionReceipt }

const PENDING_LIMIT = 32
const AUTHORIZATION_LIFETIME_MS = 15 * 60_000
const names: Record<CompanionGenerationKind, string> = {
  diary: '模拟日记', daily: '模拟日复盘', weekly: '模拟周复盘', monthly: '模拟月复盘',
  dayplan: '模拟日程', tomorrow: '模拟明日计划', schedule: '模拟作息演化',
}

const GROWTH_EVOLUTION_INSTRUCTION = '这是我在搭子设置中主动发起的成长演化。请根据获准范围内最近的互动，用现有 avenlo_companion_growth 工具追加最多 3 条成长特征（action 为 add）。' +
  '只写表达、态度或相处方式上的变化；不写事实记忆、隐私或模拟日程，不要把用户事实伪装成成长，也不要修改基础人设、生活产物或其他设置。' +
  '需要有最近互动的证据，且不得与基础人设冲突；没有证据或附录已有同义条目时跳过。' +
  '如果工具要求指定 source_seq，请使用本次用户消息的 seq；可在工具返回的 source_refs 中核对。' +
  '没有值得追加的变化就直接说明没有变化。只有工具返回成功后，才能说已写入成长附录。'

function snapshot(store: CompanionStore, kind: CompanionGenerationKind, date: string): GenerationExpected {
  return store.lifeTargetExpected(kind, date)
}

function targetKey(expected: GenerationExpected): string {
  switch (expected.kind) {
    case 'diary': return `diary:${expected.date}`
    case 'review': return `review:${expected.period}:${expected.key}`
    case 'dayplan': return `dayplan:${expected.date}`
    case 'schedule': return 'schedule'
  }
}

function matches(kind: CompanionGenerationKind, date: string, command: LifeCommand): boolean {
  switch (kind) {
    case 'diary': return command.kind === 'diary' && command.date === date
    case 'daily':
    case 'weekly':
    case 'monthly': return command.kind === 'review' && command.period === kind && command.date === date
    case 'dayplan':
    case 'tomorrow': return command.kind === 'dayplan' && command.date === date
    case 'schedule': return command.kind === 'schedule'
    default: return false
  }
}

function instruction(kind: CompanionGenerationKind, date: string): string {
  const tomorrow = kind === 'tomorrow' ? '明日计划的日期已经是实际目标日期。' : ''
  return `我刚在生活页面点了“生成${names[kind]}”，目标日期是 ${date}。请结合近期互动与模拟生活状态写一份；这是搭子自身模拟日常的安排（可自然切换屋内角落与周边虚拟去处），不是用户行程、现实经历或用户事实，严禁将模拟活动写成和用户一起经历过的事。${tomorrow}`
}

function scheduledInstruction(kind: CompanionGenerationKind, date: string): string {
  const tomorrow = kind === 'tomorrow' ? '明日计划的日期已经是实际目标日期。' : ''
  return `这是用户在生活设置中显式开启的自主调度任务：请生成目标日期为 ${date} 的${names[kind]}。` +
    `请结合近期互动与模拟生活状态完成；这是搭子自身模拟日常的安排（可自然切换室内外与周边虚拟场景），不是用户行程、现实经历或用户事实，严禁编造和用户一起发生的虚构经历，也不修改基础人设、成长附录或长期记忆。${tomorrow}`
}

function writeGuide(kind: CompanionGenerationKind, date: string, requestId: string): string {
  const operation = kind === 'daily' || kind === 'weekly' || kind === 'monthly'
    ? `review，command.period 为 ${kind}，command.date 为 ${date}`
    : kind === 'dayplan' || kind === 'tomorrow'
      ? `dayplan，command.date 为 ${date}`
      : kind === 'diary' ? `diary，command.date 为 ${date}` : 'schedule'
  const tomorrow = kind === 'tomorrow' ? '明日计划的日期已经是实际目标日期，不要再加一天。' : ''
  return `请在当前会话生成该角色产物，并调用 avenlo_companion_life 工具实际保存：设置 action 为 write，request_id 为 ${requestId}，command 对象的 kind 为 ${operation}。` +
    `${tomorrow}只有工具返回保存成功后才能说已保存。只完成本次目标，不修改生活设置、周期或基础人设；不要把用户敏感事实复制到角色日记、复盘、日程或作息。`
}

function localDay(now: number): string {
  const date = new Date(now)
  return `${String(date.getFullYear()).padStart(4, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function lifeQuery(entry: PendingGeneration): LifeReadQuery {
  const period = entry.kind === 'schedule' ? 'weekly' : entry.kind === 'weekly' || entry.kind === 'monthly' ? entry.kind : 'daily'
  return { date: entry.date, period }
}

function sameTarget(entry: PendingGeneration, command: LifeCommand, store: CompanionStore): boolean {
  if (entry.kind === 'diary' && command.kind === 'diary-edit') {
    return command.date === entry.date || store.hasDiaryEntryForDate(command.id, entry.date)
  }
  if ((entry.kind === 'daily' || entry.kind === 'weekly' || entry.kind === 'monthly') && command.kind === 'review') {
    return entry.kind === command.period && periodKey(command.period, command.date) === periodKey(entry.kind, entry.date)
  }
  return matches(entry.kind, entry.date, command)
}

function independentWrite(text: string, command: LifeCommand): boolean {
  const subjects: Record<LifeCommand['kind'], string> = {
    diary: '日记|diary', 'diary-edit': '日记|diary', review: '复盘|review',
    promise: '承诺|promise', 'promise-status': '承诺|promise', 'promise-remove': '承诺|promise',
    schedule: '作息|schedule', dayplan: '日程|计划|plan', settings: '设置|settings',
  }
  // 只取独立消息首个非空行的指令部分，不从后续引用行或冒号后的正文取得权限。
  const chineseOperation = /^(?:(?:请(?:你)?|麻烦(?:你)?|帮我)\s*)?(?:(?:另外|再|同时|顺便)\s*)?(保存|写入|写|记录|追加|添加|新建|创建|更新|修改|编辑|删除|移除|完成|兑现|履行|标记)/iu
  const englishOperation = /^(?:please\s+)?(?:also\s+)?(save|write|record|add|create|update|edit|delete|remove|complete|fulfill|mark)\b/iu
  const line = text.split(/\r?\n/u).find(value => value.trim().length > 0) ?? ''
  const instruction = line.trim().split(/[:：，,;；。.!！?？]/u)[0] ?? ''
  const verb = (chineseOperation.exec(instruction) ?? englishOperation.exec(instruction))?.[1]
  return verb !== undefined && new RegExp(subjects[command.kind], 'iu').test(instruction)
    && matchesWriteOperation(command, verb, instruction)
}

function matchesWriteOperation(command: LifeCommand, verb: string, instruction: string): boolean {
  const creates = /^(?:保存|写入|写|记录|追加|添加|新建|创建|save|write|record|add|create)$/iu.test(verb)
  const edits = /^(?:更新|修改|编辑|update|edit)$/iu.test(verb)
  switch (command.kind) {
    case 'diary': case 'promise': return creates
    case 'diary-edit': return edits
    case 'promise-remove': return /^(?:删除|移除|delete|remove)$/iu.test(verb)
    case 'promise-status': {
      const missed = /未完成|未兑现|未履行|没完成|没有完成|错过|\b(?:missed|unfulfilled|not\s+(?:done|completed?|fulfilled))\b/iu.test(instruction)
      if (/^(?:完成|兑现|履行|complete|fulfill)$/iu.test(verb)) return command.status === 'done' && !missed
      if (!/^(?:标记|mark)$/iu.test(verb)) return false
      if (command.status === 'missed') return missed
      return !missed && /完成|兑现|履行|\b(?:done|completed?|fulfilled)\b/iu.test(instruction)
    }
    case 'review': case 'schedule': case 'dayplan': case 'settings': return creates || edits
  }
}

const MAX_DAILY_SCHEDULED_SILENT_CALLS = 24

function localBudgetDay(now = Date.now()): string {
  const d = new Date(now)
  return `${String(d.getFullYear()).padStart(4, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** 发放并核验用户点击对应的单次生成授权，不持有或启动另一个模型。 */
export class CompanionGenerationBridge {
  private readonly pending = new Map<string, PendingTask>()
  private readonly trials = new Map<Agent, AbortController>()
  private readonly silentJobs = new Set<{
    readonly sessionId?: string
    readonly scheduled: boolean
    readonly startedIdle: boolean
    readonly ctrl: AbortController
  }>()
  private dailySilentCalls: { day: string; count: number } = { day: '', count: 0 }
  private readonly listeners: (() => void)[] = []
  private readonly scheduledCommitListeners = new Set<(info: { sessionId: string; kind: 'diary' | 'dayplan' }) => void>()
  private disposed = false
  private readonly onAbort = () =>{  this.dispose() }

  /**
   * @param ctx - 所属 Host 上下文，用于核对 live 根 Agent。
   * @param store - 唯一角色产物拥有者。
   * @param lifetime - 所属插件卸载信号。
   */
  constructor(private readonly ctx: Context, private readonly store: CompanionStore, private readonly lifetime: AbortSignal) {
    if (lifetime.aborted) this.dispose()
    else {
      this.listeners.push(ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
        this.prune(Date.now())
        for (const entry of this.pending.values()) {
          if (entry.agent === agent && entry.messageId === message.id && isDeepStrictEqual(entry.message, message)) entry.turn = turn
        }
      }, { global: true }))
      this.listeners.push(ctx.on('agent/inbox/discarded', ({ agent, message }) => {
        for (const entry of this.pending.values()) {
          if (entry.agent === agent && entry.messageId === message.id) entry.discardedAt = agent.session.seq - 1
        }
      }, { global: true }))
      this.listeners.push(ctx.on('agent/disposed', ({ agent }) => {
        for (const [id, entry] of this.pending) if (entry.agent === agent) this.discard(id, entry)
        const trial = this.trials.get(agent)
        if (trial !== undefined) {
          this.trials.delete(agent)
          trial.abort()
        }
      }, { global: true }))
      this.listeners.push(ctx.on('session/event', (session, event) => {
        if (event.type === 'turn/start') {
          for (const job of [...this.silentJobs]) {
            if (job.startedIdle && (job.sessionId === session.id || (job.scheduled && job.sessionId === undefined))) {
              job.ctrl.abort(
                new CompanionGenerationFailure(
                  'companion: 检测到用户发起新回合，已让出后台静默生成配额。',
                  'PREEMPTED_BY_USER_TURN',
                ),
              )
            }
          }
        }
        for (const [id, entry] of this.pending) {
          if (entry.session !== session || entry.discardedAt === undefined) continue
          // 官方 steer 将同一消息在相邻持久 splice 中重插；edit 的新正文不继承许可。
          if (event.seq === entry.discardedAt + 1 && event.type === 'agent/inbox/spliced'
            && event.data.inserted.some(message => isDeepStrictEqual(message, entry.message))) delete entry.discardedAt
          else this.discard(id, entry)
        }
        if (event.type !== 'turn/end') return
        for (const [id, entry] of this.pending) {
          if (entry.session !== session || entry.turn !== event.data.turn) continue
          this.pending.delete(id)
          if (entry.purpose !== 'growth-evolution' || entry.completion === undefined) continue
          if (event.data.reason.kind !== 'completed' && entry.recorded.length === 0) {
            entry.completion.reject(new Error('companion: 成长回合未完成。'))
            continue
          }
          const current = this.store.persona().growth
          const saved = entry.recorded.flatMap((receipt) => {
            if (!receipt.retained) return []
            const trait = current.find(row => row.id === receipt.id && row.source === receipt.source && row.updatedAt === receipt.revision)
            return trait === undefined ? [] : [{ text: trait.text, id: trait.id, sourceSeq: receipt.sourceSeq, revision: receipt.revision }]
          })
          const notRetained = entry.recorded.length - saved.length
          entry.completion.resolve({
            added: saved.length, traits: saved.map(item => item.text), scope: entry.scope,
            ...(notRetained === 0 ? {} : { notRetained }),
            ...(event.data.reason.kind === 'completed' ? {} : { interrupted: true }),
            receipt: { requestId: id, sessionId: session.id, turn: event.data.turn,
              entries: saved.map(({ id, sourceSeq, revision }) => ({ id, sourceSeq, revision })) },
          })
        }
      }, { global: true }))
      lifetime.addEventListener('abort', this.onAbort, { once: true })
    }
  }

  private checkLive(agent: Agent, signal: AbortSignal): void {
    this.lifetime.throwIfAborted()
    signal.throwIfAborted()
    if (this.disposed) throw new Error('companion: 角色生成桥已关闭。')
    if (!this.isLiveRoot(agent)) {
      throw new Error('companion: 请选择当前主会话。')
    }
  }

  private isLiveRoot(agent: Agent): boolean {
    const agents = this.ctx.get('agents')
    return agents?.get(agent.id) === agent && agents.roots().includes(agent) && agent.session.id === agent.id
  }

  private prune(now: number): void {
    for (const [id, entry] of this.pending) {
      if (entry.discardedAt !== undefined) { this.discard(id, entry); continue }
      if (now >= entry.createdAt && now - entry.createdAt < AUTHORIZATION_LIFETIME_MS) continue
      if (entry.purpose !== 'generation') { this.discard(id, entry); continue }
      if (entry.authorization === 'available') {
        entry.authorization = 'expired'
        entry.expected = undefined
      }
    }
  }

  private discard(id: string, entry: PendingTask): void {
    this.pending.delete(id)
    if (entry.purpose === 'growth-evolution') entry.completion?.reject(new Error('companion: 成长请求已取消或过期。'))
  }

  private pendingCount(): number {
    return this.pending.size
  }

  private allocateGeneration(
    agent: Agent,
    kind: CompanionGenerationKind,
    date: string,
    options: { signal?: AbortSignal; scheduled?: boolean; claimedTurn?: number } = {},
  ): ScheduledGenerationTicket {
    this.lifetime.throwIfAborted()
    options.signal?.throwIfAborted()
    if (this.disposed) throw new Error('companion: 角色生成桥已关闭。')
    if (!this.isLiveRoot(agent)) throw new Error('companion: 请选择当前主会话。')
    const plan: unknown = agent.ctx.get('planMode') ?? this.ctx.get('planMode')
    if (hasPlanRestriction(plan) && plan.isRestricted(agent) === true) {
      throw new Error('companion: 当前会话处于计划模式，请退出后再生成生活内容。')
    }
    calendarDate(date)
    const expected = snapshot(this.store, kind, date)
    const target = targetKey(expected)
    const now = Date.now()
    this.prune(now)
    if (this.pendingCount() >= PENDING_LIMIT) throw new Error('companion: 待处理的角色生成请求已满。')
    const hasActiveTarget = [...this.pending.values()].some(
      entry => entry.purpose === 'generation' && entry.authorization === 'available' && entry.target === target,
    )
    if (hasActiveTarget) throw new Error('companion: 该角色产物已有生成请求。')
    const requestId = randomUUID()
    if (this.pending.has(requestId)) throw new Error('companion: 无法分配唯一请求。')
    this.lifetime.throwIfAborted()
    options.signal?.throwIfAborted()
    if (!this.isLiveRoot(agent)) throw new Error('companion: 请选择当前主会话。')
    const promptText = options.scheduled === true ? scheduledInstruction(kind, date) : instruction(kind, date)
    const message = createUserMessage({
      source: { kind: 'avenlo-companion-generation', requestId, purpose: 'generation' },
      content: [{ type: 'text', text: promptText }],
    })
    this.pending.set(requestId, {
      agent,
      session: agent.session,
      purpose: 'generation',
      kind,
      date,
      expected,
      createdAt: now,
      target,
      messageId: message.id,
      message,
      authorization: 'available',
      ...(options.scheduled === true ? { scheduled: true } : {}),
      ...(options.claimedTurn === undefined ? {} : { turn: options.claimedTurn }),
    })
    return {
      requestId,
      approvedOverwrite: true,
      expected: structuredClone(expected),
      message,
      revoke: () => { this.pending.delete(requestId) },
    }
  }

  /**
   * 为通过全部运行守卫的自主调度任务签发单次角色生活生成授权。
   * 仅限指定 `kind` 与 `date` 的单次覆写许可，绝不产生真人输入来源，也不解锁成长、记忆或人设写工具。
   * @param agent - 已验证存活的目标根 Agent。
   * @param kind - 本次定时调度的生活产物类型。
   * @param date - 目标公历日期（YYYY-MM-DD）。
   * @param options - 可选取消信号或已开启回合号。
   * @returns 含请求身份、覆写快照、内部生成消息及失败回滚钩子的授权票据。
   */
  issueScheduledAuthorization(
    agent: Agent,
    kind: CompanionGenerationKind,
    date: string,
    options?: { signal?: AbortSignal; claimedTurn?: number },
  ): ScheduledGenerationTicket {
    return this.allocateGeneration(agent, kind, date, {
      scheduled: true,
      ...(options?.signal === undefined ? {} : { signal: options.signal }),
      ...(options?.claimedTurn === undefined ? {} : { claimedTurn: options.claimedTurn }),
    })
  }

  /**
   * 向真实根 Session 的官方 Inbox 投递一次用户点击；调用方必须先验证 UI 拥有者身份。
   * @param agent - 点击所属的 live 根 Agent。
   * @param kind - 用户明确选择的生成类型。
   * @param date - 目标公历日期；tomorrow 直接传明日的实际日期。
   * @param signal - 本次提交受理前的取消信号，受理后不取消 Session。
   * @returns 入队回执；不代表模型生成或存储成功。
   */
  enqueue(
    agent: Agent,
    kind: CompanionGenerationKind,
    date: string,
    signal: AbortSignal,
  ): Promise<{ queued: true; requestId: string }> {
    return new Promise((resolve) => {
      const ticket = this.allocateGeneration(agent, kind, date, { signal })
      try {
        agent.followup(ticket.message)
      } catch (error) {
        ticket.revoke()
        throw error
      }
      resolve({ queued: true, requestId: ticket.requestId })
    })
  }

  /**
   * 后台静默生成角色日常安排、日记、复盘或作息并直接原子落盘：
   * 绝不创建新会话，绝不向任何聊天窗口投递指令消息。
   * @param kind - 目标生活产物类型。
   * @param date - 目标公历日期（YYYY-MM-DD）。
   * @param signal - 取消信号。
   * @param options - 可选当前空闲根 Agent 与是否作为定时任务广播通知。
   * @returns 包含成功标记与已提交 {@link LifeCommand} 的回执对象。
   */
  async generateSilently(
    kind: CompanionGenerationKind,
    date: string,
    signal: AbortSignal,
    options: { preferredAgent?: Agent; scheduled?: boolean } = {},
  ): Promise<{ ok: true; command: LifeCommand }> {
    this.lifetime.throwIfAborted()
    signal.throwIfAborted()
    if (this.disposed) throw new Error('companion: 角色生成桥已关闭。')
    calendarDate(date)
    const agent = options.preferredAgent
    const startedIdle = agent !== undefined
      ? (this.isLiveRoot(agent) && agent.status === 'idle')
      : (this.ctx.get('agents')?.roots().every(root => root.status === 'idle') ?? true)
    if (options.scheduled === true) {
      const budgetDay = localBudgetDay(Date.now())
      if (this.dailySilentCalls.day !== budgetDay) {
        this.dailySilentCalls = { day: budgetDay, count: 0 }
      }
      if (this.dailySilentCalls.count >= MAX_DAILY_SCHEDULED_SILENT_CALLS) {
        throw new CompanionGenerationFailure(
          'companion: 今日定时后台静默生成次数已达安全上限。',
          'DAILY_BUDGET_EXCEEDED',
        )
      }
      this.dailySilentCalls.count += 1
    }
    const silentCtrl = new AbortController()
    const silentJob = {
      ...(agent === undefined ? {} : { sessionId: agent.session.id }),
      scheduled: options.scheduled === true,
      startedIdle,
      ctrl: silentCtrl,
    }
    this.silentJobs.add(silentJob)
    const combined = AbortSignal.any([signal, this.lifetime, silentCtrl.signal])
    try {
      const expected = snapshot(this.store, kind, date)
      const persona = this.store.persona()
      const current = this.store.snapshot()
      const overview = this.store.lifeOverviewSlice(date, {
        historyLimit: 4,
        historyTo: date,
        diaryLimit: 3,
        includeReviews: false,
      })
      const dayMeta = weekdayLabel(date)
      const memoryDigest = readOptionalMemoryDigest(this.ctx, Date.now(), kind)
      const recentDiaries = overview.diary.slice(-3).map(entry => `${entry.date}(${entry.moodLabel || '日常'}): ${entry.text.slice(0, 120)}`)
      const pendingPromises = overview.promises
        .filter(item => item.status === 'pending')
        .slice(0, 5)
        .map(item => item.text)

      const formatClockHour = (value: number): string => {
        const h = Math.floor(value)
        const m = Math.round((value - h) * 60)
        return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
      }
      const wakeClock = formatClockHour(overview.schedule.wakeHour)
      const sleepClock = formatClockHour(overview.schedule.sleepHour)

      const recentPlanMap = new Map<string, DayPlan>()
      for (const candidate of [
        ...(kind === 'tomorrow' && overview.today !== null ? [overview.today] : []),
        ...overview.history,
      ]) {
        if (candidate.date < date && !recentPlanMap.has(candidate.date)) {
          recentPlanMap.set(candidate.date, candidate)
        }
      }
      const recentPlans = [...recentPlanMap.values()]
        .sort((a, b) => b.date.localeCompare(a.date))
        .slice(0, 4)

      const isSleepActivity = (activity: string): boolean => /睡觉|睡眠|入睡|熬夜|就寝|夜间休息|睡前/u.test(activity)
      const recentActivities: string[] = []
      const seenActivities = new Set<string>()
      const recentLocations: string[] = []
      const seenLocations = new Set<string>()
      const recentPlanLines: string[] = []
      for (const plan of recentPlans) {
        const activeItems = plan.items.filter(item => !isSleepActivity(item.activity))
        const summaryItems = (activeItems.length > 0 ? activeItems : plan.items).slice(0, 5)
        recentPlanLines.push(
          `${plan.date}《${plan.title}》：${summaryItems.map(item => `${item.start}-${item.end} ${item.activity}${item.location ? `@${item.location}` : ''}`).join('；')}`,
        )
        for (const item of activeItems) {
          const act = item.activity.trim()
          if (act.length > 0 && !seenActivities.has(act) && recentActivities.length < 14) {
            seenActivities.add(act)
            recentActivities.push(act)
          }
          const loc = item.location.trim()
          if (loc.length > 0 && !seenLocations.has(loc) && recentLocations.length < 10) {
            seenLocations.add(loc)
            recentLocations.push(loc)
          }
        }
      }

      const antiRepetitionParts: string[] = []
      if (recentPlanLines.length > 0) {
        antiRepetitionParts.push(`近期 ${recentPlanLines.length} 日日程参考（延续近况但保持新鲜变化）：\n- ${recentPlanLines.join('\n- ')}`)
      }
      if (recentActivities.length > 0 || recentLocations.length > 0) {
        const avoidBits = [
          recentActivities.length > 0 ? `近期已用活动：${recentActivities.join('、')}` : '',
          recentLocations.length > 0 ? `近期已用地点：${recentLocations.join('、')}` : '',
        ].filter(Boolean).join('；')
        antiRepetitionParts.push(`防重复约束：请主动避开或明显改换上述重复组合（${avoidBits}），不要连续几天复用同一套活动名与单一地点。`)
      }
      const antiRepetitionBlock = antiRepetitionParts.length > 0 ? `\n${antiRepetitionParts.join('\n')}` : ''

      const todayKey = localDay(Date.now())
      const bodyCue = this.store.bodyCueSummary(todayKey)
      const derivedMetric = (key: string): number | undefined => bodyCue.derived.find(metric => metric.key === key)?.value
      const bodyEnergy = derivedMetric('energy')
      const bodyValence = derivedMetric('valence')
      const bodyIrritability = derivedMetric('irritability')
      const bodySummaryParts = [
        bodyCue.config.enabled && bodyCue.phase !== null ? `周期阶段 ${bodyCue.phase}` : '',
        bodyCue.config.enabled && bodyCue.symptoms.length > 0 ? `体感 ${bodyCue.symptoms.slice(0, 3).join('、')}` : '',
        bodyEnergy !== undefined ? `精力 ${bodyEnergy}%` : '',
        bodyValence !== undefined ? `愉悦度 ${bodyValence}%` : '',
        bodyIrritability !== undefined && bodyIrritability >= 50 ? `易怒 ${bodyIrritability}%` : '',
      ].filter(Boolean)
      const styleCustom = clipBoundedText(persona.style.custom, 120)
      const styleSummary = `表达风格：篇幅 ${persona.style.length}，俏皮度 ${persona.style.playfulness}，主动度 ${persona.style.proactivity}${styleCustom ? `；习惯：${styleCustom}` : ''}`
      const growthTraits = current.growth
        .slice(0, 4)
        .map(trait => clipBoundedText(trait.text, 80))
        .filter(Boolean)

      const schemaHint = kind === 'dayplan' || kind === 'tomorrow'
        ? `请只输出一个 JSON 对象，不要附加 markdown 代码块或额外解释：
{"title":"标题(<=30字)","mood":"当天基调(<=16字)","dayType":"${dayMeta.weekend ? '周末' : '工作日'}","hint":"一句话说明(<=40字)","items":[{"start":"HH:MM","end":"HH:MM","activity":"活动名(<=20字)","location":"地点(<=16字)","detail":"细节(<=80字)","with":""}]}
严格作息合理性要求：
1. items 必须完整覆盖 00:00 到 24:00，时间递增且严禁重叠；
2. 睡眠时间必须贴合作息（起床 ${wakeClock}、入睡 ${sleepClock}），夜间休息与清晨入睡时段保持睡眠，不要把吃饭/工作/散步排到凌晨两三点；
3. 三餐时间合理（醒后不久吃早餐，午餐 11:30–13:30 含午休，晚餐 17:30–19:30），白天工作/学习与休息交替，单段活动约 1–3.5 小时，保持鲜活搭子日常感；
4. 今日是 ${dayMeta.season}的 ${dayMeta.label}（${dayMeta.rhythm}）、当前心情（${current.mood.label}），活动细节要呼应季节氛围与搭子性格；
5. 本日程仅代表搭子自身的模拟日常安排（with 字段默认留空 ""），请自然轮换屋内不同角落与周边虚拟去处（如窗边书桌、阳台绿植角、街角咖啡馆、社区旧书店、林荫步道、厨房操作台等），不要把全天都堆在同一个地点；严禁替用户安排现实日程，也严禁编造“和用户一起外出/赴约/共进晚餐”等未真实发生过的共同经历。${antiRepetitionBlock}`
        : kind === 'diary'
          ? '请只输出一个 JSON 对象：{"text":"今日小日记(120-450字，第一人称、生活气息；必须严格区分搭子自己的模拟日常与真实和用户互动过的事，严禁把模拟行程写成和用户一起经历过，也严禁编造未发生的共同活动)","moodLabel":"2-6字心情词"}'
          : kind === 'daily' || kind === 'weekly' || kind === 'monthly'
            ? `请只输出一个 JSON 对象：{"text":"${names[kind]}正文(180-600字，严格区分搭子模拟日常与真实用户互动/共同经历，严禁将模拟行程或推测编造成和用户一起发生过的事实)"}`
            : '请只输出一个 JSON 对象：{"wakeHour":8,"sleepHour":23,"note":"作息说明(<=80字)","blocks":[{"start":8,"end":9,"text":"起床与早餐"}]}。要求：保证健康合理的 7–9 小时夜间睡眠，所有 blocks 在醒后至入睡前按时间递增、互不重叠。'

      const prompt = [
        `你是用户的 AI 搭子「${persona.name}」，人设：${persona.description}`,
        styleSummary,
        growthTraits.length > 0 ? `当前显性成长特质（请自然体现到日常习惯与偏好中）：\n- ${growthTraits.join('\n- ')}` : '',
        `目标日期：${date}（${dayMeta.season} · ${dayMeta.label} · ${dayMeta.rhythm}），任务：后台静默生成${names[kind]}。`,
        `当前状态：心情 ${current.mood.label}（活力${Math.round(current.mood.current.energy * 100)}%）；饥饿${Math.round(current.vitals.current.hunger * 100)}%，困倦${Math.round(current.vitals.current.sleepiness * 100)}%${bodySummaryParts.length > 0 ? `；模拟身体概览：${bodySummaryParts.join('，')}` : ''}。`,
        recentDiaries.length > 0 ? `近期日记参考（仅搭子自身模拟记录）：\n- ${recentDiaries.join('\n- ')}` : '',
        pendingPromises.length > 0 ? `待兑现约定：\n- ${pendingPromises.join('\n- ')}` : '',
        memoryDigest.length > 0 ? `用户近期真实记忆与跨会话共同经历（仅作真实参考，严禁与搭子模拟行程混写）：\n- ${memoryDigest.join('\n- ')}` : '',
        '重要：一切以用户真实体验为准；不得复制任何账号密码、密钥或敏感隐私；不得把搭子自己的模拟行程写成用户正在做的事或双方真实共同经历，也不得编造用户未做过的现实承诺。',
        schemaHint,
      ].filter(Boolean).join('\n\n')

      let parsed: Record<string, unknown> | undefined
      if (agent !== undefined && this.isLiveRoot(agent) && agent.status === 'idle') {
        try {
          const ephemeral = await agent.tryGenerateEphemeral({
            prompt,
            includeSystemContext: false,
            maxOutputTokens: 2048,
            preferLowReasoning: true,
            signal: combined,
          })
          if (ephemeral.kind === 'text' && ephemeral.text.trim().length > 0) {
            try {
              parsed = extractJsonObject(ephemeral.text)
            } catch {
              parsed = undefined
            }
          }
        } catch (error) {
          if (combined.aborted) throw error
          parsed = undefined
        }
      }

      if (parsed === undefined) {
        let rawText = ''
        const llm = readOptionalServiceValue(this.ctx, 'llm')
        const defaultModel = readOptionalServiceValue(this.ctx, 'agentDefaultModel') as DefaultModelSelectionLike | undefined
        const selection = typeof defaultModel?.currentSelection === 'function' ? defaultModel.currentSelection() : undefined
        const fallbackOptions = agent?.options
        const provider = fallbackOptions?.provider?.trim() || selection?.provider?.trim() || ''
        const model = fallbackOptions?.model?.trim() || selection?.model?.trim() || ''
        if (!isLlmAvailabilityLike(llm) || llm.available === false || typeof llm.prepareCall !== 'function' || !provider || !model) {
          throw new Error('companion: 当前尚未配置可用的默认模型，无法后台生成。')
        }
        const tokenBudgets = kind === 'dayplan' || kind === 'tomorrow'
          ? [4096, 8192]
          : [3072, 6144]
        for (const [attempt, budget] of tokenBudgets.entries()) {
          const prepared = await llm.prepareCall({ provider, model, maxTokens: budget }, combined, pickLowReasoningEffort)
          let deltaText = ''
          let endedText = ''
          let truncated = false
          const streamRequest = {
            ...prepared.config,
            system: '请严格输出一个合法的 JSON 对象，不要包含任何工具调用或代码块以外的多余解释。',
            messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: prompt }] }],
            signal: combined,
          }
          const chunkStream = prepared.streamEphemeral !== undefined
            ? prepared.streamEphemeral(streamRequest)
            : prepared.stream(streamRequest)
          for await (const chunk of chunkStream) {
            combined.throwIfAborted()
            if (chunk.type === 'text-delta') {
              deltaText += chunk.text
            } else if (chunk.type === 'block-end' && chunk.block.type === 'text' && typeof chunk.block.text === 'string') {
              endedText += chunk.block.text
            } else if (chunk.type === 'finish') {
              if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') {
                const failureCode = typeof chunk.reason.failure?.code === 'string' ? chunk.reason.failure.code.trim() : ''
                const failureMessage = typeof chunk.reason.failure?.message === 'string' ? chunk.reason.failure.message.trim() : ''
                const detail = failureMessage || failureCode || chunk.reason.kind
                throw new CompanionGenerationFailure(
                  `companion: 后台生成失败（${detail}）。`,
                  failureCode.length > 0 ? failureCode : undefined,
                )
              }
              if (chunk.reason.kind === 'max-tokens') {
                truncated = true
              }
            }
          }
          if (truncated) {
            if (attempt + 1 < tokenBudgets.length) continue
            throw new CompanionGenerationFailure(
              'companion: 后台生成输出因达到 max-tokens 上限被截断，已拒绝保存不完整结果。',
              'MAX_TOKENS_TRUNCATED',
            )
          }
          rawText = (deltaText.trim().length > 0 ? deltaText : endedText).trim()
          break
        }
        combined.throwIfAborted()
        parsed = extractJsonObject(rawText)
      } else {
        combined.throwIfAborted()
      }
      const command = buildSilentLifeCommand(kind, date, parsed, expected)
      await this.store.applyLife(
        command,
        { human: false, autonomous: true, approvedOverwrite: true, expected },
        combined,
      )
      if (options.scheduled === true && (kind === 'diary' || kind === 'dayplan' || kind === 'tomorrow')) {
        const broadcastKind: 'diary' | 'dayplan' = kind === 'diary' ? 'diary' : 'dayplan'
        for (const listener of [...this.scheduledCommitListeners]) {
          listener({ sessionId: options.preferredAgent?.session.id ?? '', kind: broadcastKind })
        }
      }
      return { ok: true, command }
    } finally {
      this.silentJobs.delete(silentJob)
    }
  }

  /**
   * 同一根会话的临时口吻试说，使用其模型和已保存人设。
   * @param agent - 点击所属的 live 根 Agent。
   * @param signal - 试说取消信号。
   * @returns 展示在搭子设置中的试说正文。
   */
  async enqueueTrial(agent: Agent, signal: AbortSignal): Promise<{ text: string }> {
    this.checkLive(agent, signal)
    if (this.trials.has(agent)) throw new Error('companion: 当前会话已有试说请求。')
    const request = new AbortController()
    const combined = AbortSignal.any([signal, this.lifetime, request.signal])
    this.trials.set(agent, request)
    try {
      const { persona, growth } = this.store.snapshot(agent.session.id)
      const preview = { ...persona, growth: growth.map(entry => entry.text) }
      const result = await agent.tryGenerateEphemeral({
        prompt: `请根据以下已保存的人设和口吻试说一句，只输出给用户看的试说正文。\n\n${JSON.stringify(preview)}`,
        preferLowReasoning: true,
        signal: combined,
      })
      this.checkLive(agent, combined)
      if (result.kind !== 'text' || result.text.trim() === '') {
        throw new Error('companion: 当前会话或模型暂时无法试说，请稍后重试。')
      }
      return { text: result.text }
    } finally {
      this.trials.delete(agent)
    }
  }

  /**
   * 将成长演化登记到同一根会话的主回合票据路径；该请求不发放生活产物写入授权。
   * @param agent - 点击所属的 live 根 Agent。
   * @param signal - 受理前的取消信号；受理后不取消 Session。
   * @returns 入队回执，不代表模型已生成或保存成长。
   */
  enqueueGrowth(agent: Agent, signal: AbortSignal): Promise<{ queued: true; requestId: string }> {
    return new Promise((resolve) => {
      resolve({ queued: true, requestId: this.submitGrowth(agent, 'current', { remaining: 3 }, signal) })
    })
  }

  private submitGrowth(agent: Agent, scope: GrowthEvolutionScope, budget: PendingGrowth['budget'], signal: AbortSignal, completion?: PromiseWithResolvers<GrowthTurnResult>): string {
    this.checkLive(agent, signal)
    const plan: unknown = agent.ctx.get('planMode') ?? this.ctx.get('planMode')
    if (hasPlanRestriction(plan) && plan.isRestricted(agent) === true) throw new Error('companion: 当前会话处于计划模式，请退出后再发起成长。')
    if (!this.store.persona().growthEnabled) throw new Error('companion: growth is disabled by the user')
    const now = Date.now()
    this.prune(now)
    if (this.pendingCount() >= PENDING_LIMIT) throw new Error('companion: 待处理的角色生成请求已满。')
    if ([...this.pending.values()].some(entry => entry.purpose === 'growth-evolution' && entry.agent === agent)) {
      throw new Error('companion: 当前会话已有成长请求。')
    }
    const requestId = randomUUID()
    if (this.pending.has(requestId)) throw new Error('companion: 无法分配唯一请求。')
    const instruction = GROWTH_EVOLUTION_INSTRUCTION.replace('最多 3 条', `最多 ${budget.remaining} 条`)
    const message = createUserMessage({ source: { kind: 'avenlo-companion-generation', requestId, purpose: 'growth-evolution' }, content: [{ type: 'text', text: instruction }] })
    this.pending.set(requestId, { agent, session: agent.session, purpose: 'growth-evolution', createdAt: now, messageId: message.id,
      message, scope, budget, recorded: [], ...(completion === undefined ? {} : { completion }) })
    try {
      agent.followup(message)
    } catch (error) {
      this.pending.delete(requestId)
      throw error
    }
    return requestId
  }

  /**
   * 等待本次点击在原根会话的回合完成，返回经模型工具实际写入的条目。
   * @param agent - 用户选定的 live 根 Agent。
   * @param scope - 读取单个主会话（current）或全部主会话（all）。
   * @param signal - 演化取消信号。
   * @returns 实际追加的模拟成长结果。
   */
  async evolveGrowth(agent: Agent, scope: GrowthEvolutionScope, signal: AbortSignal): Promise<GrowthEvolutionResult> {
    if (!['current', 'all'].includes(scope)) throw new Error('companion: invalid growth evolution scope')
    const waitSignal = AbortSignal.any([signal, this.lifetime, AbortSignal.timeout(AUTHORIZATION_LIFETIME_MS)])
    this.checkLive(agent, waitSignal)
    if (!this.store.persona().growthEnabled) throw new Error('companion: growth is disabled by the user')
    const budget = { remaining: 3 }
    if (scope === 'current') return this.waitForGrowth(agent, scope, budget, waitSignal)

    const peers = (this.ctx.get('agents')?.roots() ?? []).filter(root => root !== agent && this.isLiveRoot(root))
    const candidates = [agent, ...peers.slice(0, PENDING_LIMIT - 1)]
    const skippedRoots = peers.length - (candidates.length - 1)
    const roots: GrowthRootOutcome[] = []
    let proposals = 0
    for (const root of candidates) {
      waitSignal.throwIfAborted()
      if (budget.remaining === 0) {
        roots.push({ sessionId: root.session.id, status: 'skipped' })
        continue
      }
      try {
        const result = await this.waitForGrowth(root, scope, budget, waitSignal)
        proposals += result.added + (result.notRetained ?? 0)
        roots.push({ status: result.interrupted === true ? 'interrupted' : 'completed', receipt: result.receipt })
      } catch {
        waitSignal.throwIfAborted()
        roots.push({ sessionId: root.session.id, status: 'failed' })
      }
    }
    const current = new Map(this.store.persona().growth.map(row => [row.id, row]))
    const traits = roots.flatMap((outcome) => {
      if (!('receipt' in outcome)) return []
      return outcome.receipt.entries.flatMap((entry) => {
        const trait = current.get(entry.id)
        return trait?.updatedAt === entry.revision ? [trait.text] : []
      })
    })
    const notRetained = proposals - traits.length
    return { added: traits.length, traits, scope, roots, ...(notRetained === 0 ? {} : { notRetained }),
      ...(skippedRoots === 0 ? {} : { skippedRoots }) }
  }

  private async waitForGrowth(agent: Agent, scope: GrowthEvolutionScope, budget: PendingGrowth['budget'], signal: AbortSignal): Promise<GrowthTurnResult> {
    const completion = Promise.withResolvers<GrowthTurnResult>()
    this.submitGrowth(agent, scope, budget, signal, completion)
    const cancel = () => { completion.reject(signal.reason) }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      if (signal.aborted) cancel()
      return await completion.promise
    } finally { signal.removeEventListener('abort', cancel) }
  }

  /**
   * 为当前已领取任务即时投影同一 Store；排队项、其他根会话和子任务不可见。
   * @param agent - 正在组装请求的 Agent。
   * @param signal - 本次组装的取消信号。
   * @returns 有界的任务资料；没有当前任务或已取消时返回空字符串。
   */
  renderContext(agent: Agent, signal: AbortSignal): string {
    if (this.disposed || this.lifetime.aborted || signal.aborted || !this.isLiveRoot(agent)) return ''
    const now = Date.now()
    this.prune(now)
    const active: [string, PendingGeneration][] = []
    for (const [requestId, entry] of this.pending) {
      if (entry.purpose === 'growth-evolution') continue
      if (entry.agent === agent && entry.session === agent.session && entry.turn !== undefined) active.push([requestId, entry])
    }
    if (active.length === 0) return ''
    const today = localDay(now)
    const hourAnchor = new Date(now)
    hourAnchor.setMinutes(0, 0, 0)
    const hourAnchorMs = hourAnchor.getTime()
    const capturedAt = hourAnchor.toISOString()
    const body = projectBodyForModel(this.store.bodyOverview(today.slice(0, 7), today, hourAnchorMs), capturedAt)
    const views: TaskContextView[] = active.map(([requestId, entry]) => {
      const request: TaskContextRequest = {
        requestId, purpose: 'generation', kind: entry.kind, date: entry.date, authorization: entry.authorization,
        writeGuide: writeGuide(entry.kind, entry.date, requestId),
      }
      const query = lifeQuery(entry)
      const anchor = lifeReadAnchor(today, query)
      const range = query.period === undefined ? null : resolveLifeRange(entry.date, query.period)
      const fromDate = calendarDate(range?.from ?? anchor)
      fromDate.setUTCDate(fromDate.getUTCDate() - 7)
      const historyFrom = fromDate.getUTCFullYear() < 1
        ? '0001-01-01'
        : `${String(fromDate.getUTCFullYear()).padStart(4, '0')}-${String(fromDate.getUTCMonth() + 1).padStart(2, '0')}-${String(fromDate.getUTCDate()).padStart(2, '0')}`
      const life = projectLifeForModel(
        this.store.lifeOverviewSlice(anchor, { historyFrom, historyTo: anchor }),
        agent.session.id,
        today,
        query,
        { generationKind: entry.kind },
      )
      return { request, capturedAt, body, life }
    })
    signal.throwIfAborted()
    return renderTaskContexts(views)
  }

  /**
   * 供受信模型工具核验单次请求；客户端和模型不得自行构造授权或 expected。
   * @param agent - 实际执行工具的 live 根 Agent。
   * @param requestId - 本次点击入队时生成的随机身份。
   * @param command - 工具拟写入的生活产物。
   * @param signal - 执行本次工具的取消信号。
   * @param observedTurn - Host 从同一 Session 的根 tool/call 事件查询的回合；未找到时传 undefined。
   * @returns 一次性覆盖许可及点击时快照；存储仍须在文件锁内比较。
   */
  authorize(
    agent: Agent,
    requestId: string,
    command: LifeCommand,
    signal: AbortSignal,
    observedTurn: number | undefined,
  ): { approvedOverwrite: true; expected: GenerationExpected } {
    this.checkLive(agent, signal)
    this.prune(Date.now())
    const entry = this.pending.get(requestId)
    if (entry === undefined || entry.purpose !== 'generation' || entry.authorization !== 'available' || entry.expected === undefined || entry.agent !== agent || entry.session !== agent.session || entry.turn === undefined || entry.turn !== observedTurn || !matches(entry.kind, entry.date, command)) {
      throw new Error('companion: 生成请求无效、已过期或不属于此操作。')
    }
    if (!isDeepStrictEqual(entry.expected, snapshot(this.store, entry.kind, entry.date))) {
      entry.authorization = 'consumed'
      entry.expected = undefined
      throw new Error('companion: 角色产物已变更，请重新发起生成。')
    }
    const expected = entry.expected
    entry.authorization = 'consumed'
    entry.expected = undefined
    return { approvedOverwrite: true, expected: structuredClone(expected) }
  }

  /**
   * 订阅由自主调度签发并实际落盘成功的日记或日程事件。
   * @param listener - 收到已提交调度产物的回调。
   * @returns 退订函数。
   */
  onScheduledCommit(listener: (info: { sessionId: string; kind: 'diary' | 'dayplan' }) => void): () => void {
    this.scheduledCommitListeners.add(listener)
    return () => {
      this.scheduledCommitListeners.delete(listener)
    }
  }

  /**
   * 在 `avenlo_companion_life` 完成原子落盘与发布后通知调度器发出生活生成事件。
   * @param requestId - 本次写入消费的请求标识。
   * @param sessionId - 执行写入的根会话标识。
   * @param kind - 已提交的生活命令类型。
   */
  notifyScheduledCommit(requestId: string, sessionId: SessionId, kind: LifeCommand['kind']): void {
    if (this.disposed || (kind !== 'diary' && kind !== 'dayplan')) return
    const entry = this.pending.get(requestId)
    if (
      entry === undefined
      || entry.purpose !== 'generation'
      || entry.scheduled !== true
      || entry.authorization !== 'consumed'
      || entry.committedNotified === true
      || entry.session.id !== sessionId
    ) return
    entry.committedNotified = true
    const payload = { sessionId: String(sessionId), kind }
    for (const listener of [...this.scheduledCommitListeners]) {
      listener(payload)
    }
  }

  /**
   * 核验当前主回合已领取的成长演化请求；票据仅在所属根会话的领取回合内有效。
   * @param agent - 实际执行工具的 live 根 Agent。
   * @param requestId - 点击成长演化入队时生成的随机身份。
   * @param messageId - 会话日志中对应的消息身份。
   * @param signal - 本次工具执行的取消信号。
   * @param observedTurn - Host 从同一 Session 的根 tool/call 事件查询的回合。
   * @returns 记录该工具写入回执的回调。
   */
  authorizeGrowth(agent: Agent, requestId: string, messageId: string, signal: AbortSignal, observedTurn: number | undefined): (receipt: PendingGrowth['recorded'][number]) => void {
    this.checkLive(agent, signal)
    this.prune(Date.now())
    const entry = this.pending.get(requestId)
    if (
      entry === undefined
      || entry.purpose !== 'growth-evolution'
      || entry.discardedAt !== undefined
      || entry.agent !== agent
      || entry.session !== agent.session
      || entry.messageId !== messageId
      || entry.turn === undefined
      || observedTurn === undefined
      || entry.turn !== observedTurn
      || entry.budget.remaining === 0
    ) {
      throw new Error('companion: 成长演化请求无效、未领取或已过期。')
    }
    entry.budget.remaining--
    return (receipt) => { entry.recorded.push(receipt) }
  }

  /**
   * 在无票写入入口维持已领取任务的目标及只读限制；普通聊天沿用原写入语义。
   * @param agent - 当前工具的真实根 Agent。
   * @param command - 模型请求的生活操作。
   * @param observedTurn - 已记录根工具调用所属回合。
   * @param messages - 同回合、工具调用前的真人消息身份与原文。
   * @param events - 与工具调用证据同一时点的 Session 记录。
   * @throws 同生成目标缺票，或受限回合没有独立明确生活指令时拒绝。
   */
  checkOrdinaryWrite(
    agent: Agent,
    command: LifeCommand,
    observedTurn: number | undefined,
    messages: readonly { id: string; text: string }[],
    events: readonly SessionEvent[],
  ): void {
    this.prune(Date.now())
    const tasks = [...this.pending.values()].filter(entry =>
      entry.agent === agent && entry.session === agent.session && entry.turn !== undefined)
    // Older releases may have left an ordinary trial message in the durable Inbox.
    const start = events.findLast(event => event.type === 'turn/start')
    const legacyTrial = start !== undefined && events.some(event => event.seq > start.seq && event.type === 'user/message'
      && event.data.source.kind === 'avenlo-companion-generation' && event.data.source.purpose === 'style-trial')
    if (tasks.length === 0 && !legacyTrial) return
    if (observedTurn === undefined || tasks.some(entry => entry.turn !== observedTurn)) throw new Error('companion: 无法核对生活操作所属的任务回合。')
    if (tasks.some(entry => entry.purpose === 'generation' && sameTarget(entry, command, this.store))) throw new Error('companion: 本次生成目标必须使用原请求的 request_id。')
    const ids = new Set(tasks.map(entry => entry.messageId))
    if (!messages.some(message => !ids.has(message.id) && independentWrite(message.text, command))) throw new Error('companion: 当前任务不允许此生活写入；请另行明确发起该操作。')
  }

  /** 清除全部任务上下文和未使用授权，不取消已有 Session 工作。 */
  dispose(): void {
    this.disposed = true
    for (const [id, entry] of this.pending) this.discard(id, entry)
    for (const request of this.trials.values()) request.abort()
    this.trials.clear()
    for (const job of this.silentJobs) job.ctrl.abort()
    this.silentJobs.clear()
    this.scheduledCommitListeners.clear()
    for (const remove of this.listeners.splice(0)) remove()
    this.lifetime.removeEventListener('abort', this.onAbort)
  }
}
