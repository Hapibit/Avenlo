/** 角色生活和身体操作只通过确切的根 Agent 进入同一 CompanionStore。 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import { checkNoCredentialRetention, checkRetentionConsent } from './growth-retention.ts'
import { lifeReadAnchor, projectBodyForModel, projectLifeForModel } from './context.ts'
import type { LifeReadQuery } from './context.ts'
import type { CompanionGenerationBridge } from './generation.ts'
import { isPersonalHistoryIsolatedLens, readMemorySessionLens } from './index-runtime-helpers.ts'
import { inspectCompanionSession } from './session-evidence.ts'
import { calendarDate } from './life.ts'
import type { LifeCommand, LifeOverview } from './life.ts'
import type { CompanionStore } from './store.ts'
import { renderCompanionBodyOutput, renderCompanionLifeOutput } from './tool-render.ts'
import type { BodyActionOutcome, BodyOverview } from './types.ts'
import {
  assertNotInPlanMode,
  collectLifeCommandTexts,
  DUE_AT_FORMAT_EXAMPLE,
  isLiveRootAgent,
  isRecord,
  localDay,
  parseClockMinutes,
  parseDueAtMs,
  pickDefined,
  verifiedPetTextForEvent,
  verifiedVoiceTextForEvent,
} from './shared.ts'

const outputSchema = { type: 'object', additionalProperties: false, properties: { result: { type: 'string', required: true } } } as const
const lifeOutput = {
  schema: outputSchema,
  render: (args: { action?: string }, value: { result: string }) => [{ type: 'text' as const, text: renderCompanionLifeOutput(args, value.result) }],
} as const
const bodyOutput = {
  schema: outputSchema,
  render: (args: { action?: string }, value: { result: string }) => [{ type: 'text' as const, text: renderCompanionBodyOutput(args, value.result) }],
} as const

const itemSchema = { type: 'object', additionalProperties: false, properties: {
  start: { type: 'string', required: true, examples: ['09:00'] as string[], description: '开始时间 HH:MM（00:00–23:59，不可填 24:00），例如 09:00。' },
  end: { type: 'string', required: true, examples: ['10:00'] as string[], description: '结束时间 HH:MM（必须大于 start；"24:00" 仅允许作为午夜结束时间）。' },
  activity: { type: 'string', required: true, description: '模拟活动名（<=40 字符）。' },
  location: { type: 'string', description: '可选地点（<=40 字符，默认“虚拟小屋”）。' },
  detail: { type: 'string', description: '可选细节（<=160 字符，默认空串）。' },
  with: { type: 'string', description: '可选同行人（<=40 字符，默认留空 ""）。' },
} } as const
const commandSchema = { type: 'object', additionalProperties: true,
  description: '按 kind 提供相应字段：diary 需 date/text；diary-edit 需 id/date/text/expectedText（改日期/心情时分别必传 expectedDate/expectedMoodLabel）；review 需 period/date/text；promise 需 text（承诺的完成状态变更与删除仅限用户在界面点击确认，AI 仅负责记录与提醒）；schedule 需 wakeHour/sleepHour（note 可省）；dayplan 需 date/items（title/mood 可省；结束时间允许 "24:00" 表示午夜）。',
  properties: {
    kind: { type: 'string', required: true, enum: ['diary', 'diary-edit', 'review', 'promise', 'schedule', 'dayplan'] },
    date: { type: 'string', examples: ['2026-11-13'] as string[], description: '角色产物日期 YYYY-MM-DD。' },
    text: { type: 'string', description: '模拟角色文本（diary <=2000 字，review <=4000 字，promise <=300 字），不是用户事实、真实经历或凭据。' },
    moodLabel: { type: 'string', description: '日记的模拟心情（<=128 字），可省略。' },
    id: { type: 'string', description: '已有日记的稳定身份（<=256 字）。' },
    expectedText: { type: 'string', description: 'diary-edit 必填：编辑日记前已读取的原文；变化时拒绝。' },
    expectedDate: { type: 'string', description: 'diary-edit 修改日期时必填：编辑前原日期 YYYY-MM-DD。' },
    expectedMoodLabel: { type: 'string', description: 'diary-edit 修改心情时必填：编辑前原心情标签。' },
    period: { type: 'string', enum: ['daily', 'weekly', 'monthly'], description: 'review 必填：复盘周期（daily 日复盘 / weekly 周复盘 / monthly 月复盘）。' },
    dueAt: {
      type: 'string',
      examples: ['2026-12-25T23:00:00+08:00'] as string[],
      description: `promise 可选到期时刻：${DUE_AT_FORMAT_EXAMPLE}（字符串亦支持纯数字 Unix 毫秒如 "1763114400000"）；不设置可省略。`,
    },
    wakeHour: { type: 'number', description: '模拟起床小时，0 至小于 24。' },
    sleepHour: { type: 'number', description: '模拟入睡小时，0 至 24。' },
    note: { type: 'string', description: '模拟作息说明（<=200 字），可省略（默认空串）。' },
    blocks: {
      type: 'array',
      description: 'schedule 可选：作息时段列表，每项需含 start/end（0–24 小时数值，end > start，24 仅作结束）与 text（模拟活动说明，<=200 字）。',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          start: { type: 'number', required: true, description: '时段开始小时（0 至小于 24，如 9 或 9.5）。' },
          end: { type: 'number', required: true, description: '时段结束小时（大于 start 且不超过 24，如 12 或 23.5）。' },
          text: { type: 'string', required: true, description: '该作息时段的模拟活动说明（非空，<=200 字）。' },
        },
      },
    },
    title: { type: 'string', description: '模拟日程标题（<=80 字），可省略（默认空串）。' },
    mood: { type: 'string', description: '模拟日程心情（<=40 字），可省略（默认空串）。' },
    items: { type: 'array', items: itemSchema, description: 'dayplan 必填：当日模拟日程项列表，每项需含 start/end（HH:MM，"24:00" 仅允许作结束时间）与 activity（<=40 字）。' },
    dayType: { type: 'string', description: 'dayplan 可选：当日类型标记（如 "工作日"、"周末"、"休息日"，<=80 字）。' },
    hint: { type: 'string', description: 'dayplan 可选：当日安排备注或心情线索（<=2000 字）。' },
  },
} as const

type ModelDayPlanItem = {
  start: string
  end: string
  activity: string
  location?: string | undefined
  detail?: string | undefined
  with?: string | undefined
}

type ModelCommand = {
  kind: Exclude<LifeCommand['kind'], 'settings' | 'promise-status' | 'promise-remove'>
  date?: string | undefined
  text?: string | undefined
  moodLabel?: string | undefined
  id?: string | undefined
  expectedText?: string | undefined
  expectedDate?: string | undefined
  expectedMoodLabel?: string | undefined
  period?: 'daily' | 'weekly' | 'monthly' | undefined
  dueAt?: number | undefined
  wakeHour?: number | undefined
  sleepHour?: number | undefined
  note?: string | undefined
  blocks?: { start: number; end: number; text: string }[] | undefined
  title?: string | undefined
  mood?: string | undefined
  items?: ModelDayPlanItem[] | undefined
  dayType?: string | undefined
  hint?: string | undefined
}

type RawModelCommand = Omit<ModelCommand, 'dueAt'> & {
  dueAt?: number | string | undefined
}

const COMMAND_FIELD_HINTS: Readonly<Record<string, string>> = {
  command: '需传入带 kind（diary / diary-edit / review / promise / schedule / dayplan）的对象',
  date: '格式 YYYY-MM-DD，例如 "2026-12-25"',
  text: '非空模拟角色正文',
  id: '请先调用 avenlo_companion_life({ action: "get" }) 获取目标条目 id',
  expectedText: '请先调用 action="get" 读取编辑前的日记原文',
  period: '允许值：daily / weekly / monthly',
  wakeHour: '0 至小于 24 的小时数值，例如 8 或 7.5',
  sleepHour: '0 至 24 的小时数值，例如 23 或 23.5',
  items: '非空日程数组，每项含 start/end（如 "09:00"）与 activity',
}
const COMMAND_KEY_ALIASES: Record<string, string> = Object.assign(Object.create(null) as Record<string, string>, {
  mood_label: 'moodLabel',
  expected_text: 'expectedText',
  expected_date: 'expectedDate',
  expected_mood_label: 'expectedMoodLabel',
  due_at: 'dueAt',
  wake_hour: 'wakeHour',
  sleep_hour: 'sleepHour',
  day_type: 'dayType',
})

const TOP_KEY_ALIASES: Record<string, string> = Object.assign(Object.create(null) as Record<string, string>, {
  requestId: 'request_id',
  item_offset: 'itemOffset',
  item_limit: 'itemLimit',
})

function normalizeAliasedRecord(
  raw: Record<string, unknown>,
  aliases: Record<string, string>,
  scopeLabel: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue
    const canonical = (Object.hasOwn(aliases, key) ? aliases[key] : undefined) ?? key
    if (Object.hasOwn(out, canonical)) {
      throw new ToolArgsError([`companion life: ${scopeLabel} 请勿同时传入 ${canonical} 与别名 ${key}`])
    }
    out[canonical] = value
  }
  return out
}

function normalizeModelCommandKeys(raw: Record<string, unknown>): Record<string, unknown> {
  const out = normalizeAliasedRecord(raw, COMMAND_KEY_ALIASES, 'command')
  if ((out['kind'] === 'diary' || out['kind'] === 'diary-edit') && Object.hasOwn(out, 'mood')) {
    if (Object.hasOwn(out, 'moodLabel')) {
      throw new ToolArgsError(['companion life: command 请勿同时传入 moodLabel 与别名 mood'])
    }
    out['moodLabel'] = out['mood']
    Reflect.deleteProperty(out, 'mood')
  }
  return out
}

function optString(record: Record<string, unknown>, key: string, prefix: string): string | undefined {
  if (!Object.hasOwn(record, key)) return undefined
  const value = record[key]
  if (typeof value !== 'string') throw new ToolArgsError([`companion life: ${prefix}${key} 必须为字符串`])
  return value
}

function optNumber(record: Record<string, unknown>, key: string, prefix: string): number | undefined {
  if (!Object.hasOwn(record, key)) return undefined
  const value = record[key]
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new ToolArgsError([`companion life: ${prefix}${key} 必须为有限数字`])
  return value
}

function optEnum<const T extends readonly string[]>(
  record: Record<string, unknown>,
  key: string,
  allowedValues: T,
  prefix: string,
): T[number] | undefined {
  if (!Object.hasOwn(record, key)) return undefined
  const value = record[key]
  const matched = typeof value === 'string' ? allowedValues.find(item => item === value) : undefined
  if (matched === undefined) {
    throw new ToolArgsError([`companion life: ${prefix}${key} 必须为 ${allowedValues.join(' / ')} 之一`])
  }
  return matched
}

function coerceLifeDueAtArgs(rawArgs: unknown): unknown {
  if (!isRecord(rawArgs) || !isRecord(rawArgs['command'])) return rawArgs
  const cmd = rawArgs['command']
  if (typeof cmd['dueAt'] !== 'number') return rawArgs
  const value = cmd['dueAt']
  const coerced = Number.isFinite(value) && value >= 0 && Number.isFinite(new Date(value).getTime())
    ? new Date(Math.trunc(value)).toISOString()
    : String(value)
  return { ...rawArgs, command: { ...cmd, dueAt: coerced } }
}

function optDueAt(record: Record<string, unknown>, key: string, prefix: string): number | undefined {
  if (!Object.hasOwn(record, key)) return undefined
  const raw = record[key]
  const candidate = typeof raw === 'string' && /^\d{1,16}$/u.test(raw.trim()) ? Number(raw.trim()) : raw
  const parsed = parseDueAtMs(candidate)
  if (parsed === null) {
    throw new ToolArgsError([`companion life: ${prefix}${key} 必须为${DUE_AT_FORMAT_EXAMPLE}`])
  }
  return parsed
}

function required<T>(value: T | undefined, field: string, kind?: string): T {
  if (value === undefined) {
    const hint = COMMAND_FIELD_HINTS[field]
    const scope = kind === undefined ? '' : ` for kind="${kind}"`
    throw new ToolArgsError([`companion life: missing ${field}${scope}${hint === undefined ? '' : `（${hint}）`}`])
  }
  return value
}

function assertLifeText(value: string, maxChars: number, field: string, allowEmpty = false): string {
  const trimmed = value.trim()
  if (!allowEmpty && trimmed.length === 0) {
    throw new ToolArgsError([`companion life: command.${field} 不能为空`])
  }
  if (Array.from(trimmed).length > maxChars) {
    throw new ToolArgsError([`companion life: command.${field} 长度不能超过 ${maxChars} 个字符`])
  }
  return value
}

function assertLifeDate(value: string, field: string): string {
  try {
    calendarDate(value)
    return value
  } catch (error: unknown) {
    if (!(error instanceof Error)) throw error
    throw new ToolArgsError([`companion life: command.${field} 必须为合法 YYYY-MM-DD 日期`])
  }
}

function assertDayplanItems(items: unknown): ModelDayPlanItem[] {
  if (!Array.isArray(items) || items.length === 0) {
    throw new ToolArgsError(['companion life: command.items 必须为非空日程数组'])
  }
  return items.map((rawItem: unknown, idx) => {
    if (!isRecord(rawItem)) {
      throw new ToolArgsError([`companion life: command.items[${idx}] 必须为对象`])
    }
    const rawStart = rawItem['start']
    const startMin = typeof rawStart === 'string' ? parseClockMinutes(rawStart, false) : null
    if (startMin === null || typeof rawStart !== 'string') {
      throw new ToolArgsError([`companion life: command.items[${idx}].start 必须为 HH:MM（00:00–23:59，"24:00" 仅允许作为结束时间）`])
    }
    const rawEnd = rawItem['end']
    const endMin = typeof rawEnd === 'string' ? parseClockMinutes(rawEnd, true) : null
    if (endMin === null || endMin <= startMin || typeof rawEnd !== 'string') {
      throw new ToolArgsError([`companion life: command.items[${idx}].end 必须为 HH:MM 且大于 start（允许 "24:00" 作为午夜结束时间）`])
    }
    const rawActivity = rawItem['activity']
    const rawLocation = rawItem['location'] ?? '虚拟小屋'
    const rawDetail = rawItem['detail'] ?? ''
    const rawWith = rawItem['with'] ?? ''
    if (typeof rawActivity !== 'string') {
      throw new ToolArgsError([`companion life: command.items[${idx}].activity 必须为字符串`])
    }
    if (typeof rawLocation !== 'string') {
      throw new ToolArgsError([`companion life: command.items[${idx}].location 必须为字符串`])
    }
    if (typeof rawDetail !== 'string') {
      throw new ToolArgsError([`companion life: command.items[${idx}].detail 必须为字符串`])
    }
    if (typeof rawWith !== 'string') {
      throw new ToolArgsError([`companion life: command.items[${idx}].with 必须为字符串`])
    }
    const activity = assertLifeText(rawActivity, 40, `items[${idx}].activity`, true)
    const location = assertLifeText(rawLocation, 40, `items[${idx}].location`, true)
    const detail = assertLifeText(rawDetail, 160, `items[${idx}].detail`, true)
    const withWho = assertLifeText(rawWith, 40, `items[${idx}].with`, true)
    return { start: rawStart, end: rawEnd, activity, location, detail, with: withWho }
  })
}

function assertScheduleBounds(
  wakeHour: number,
  sleepHour: number,
  note: string,
  blocks?: unknown,
): { start: number; end: number; text: string }[] | undefined {
  if (wakeHour < 0 || wakeHour >= 24) throw new ToolArgsError(['companion life: command.wakeHour 必须满足 0 <= wakeHour < 24'])
  if (sleepHour < 0 || sleepHour > 24) throw new ToolArgsError(['companion life: command.sleepHour 必须满足 0 <= sleepHour <= 24'])
  assertLifeText(note, 200, 'note', true)
  if (blocks === undefined) return undefined
  if (!Array.isArray(blocks)) throw new ToolArgsError(['companion life: command.blocks 必须为数组'])
  return blocks.map((rawBlock: unknown, idx) => {
    if (!isRecord(rawBlock)) {
      throw new ToolArgsError([`companion life: command.blocks[${idx}] 必须为对象`])
    }
    const start = rawBlock['start']
    const end = rawBlock['end']
    const text = rawBlock['text']
    if (
      typeof start !== 'number' || !Number.isFinite(start) || start < 0 || start >= 24
      || typeof end !== 'number' || !Number.isFinite(end) || end <= start || end > 24
    ) {
      throw new ToolArgsError([`companion life: command.blocks[${idx}] 须满足 0 <= start < end <= 24`])
    }
    if (typeof text !== 'string') throw new ToolArgsError([`companion life: command.blocks[${idx}].text 必须为字符串`])
    assertLifeText(text, 200, `blocks[${idx}].text`)
    return { start, end, text }
  })
}

/** Disallow fields for a different operation even though the shared schema describes all operations. */
function commandFromModel(rawInput: RawModelCommand): Exclude<LifeCommand, { kind: 'settings' | 'promise-status' | 'promise-remove' }> {
  const normalized = normalizeModelCommandKeys(rawInput)
  const rawKind: unknown = normalized['kind']
  if (rawKind === 'promise-status' || rawKind === 'promise-remove') {
    throw new ToolArgsError(['companion life: 承诺的完成状态只能由用户在界面点击确认，AI 仅负责记录与提醒'])
  }
  const allowed: Record<ModelCommand['kind'], readonly string[]> = {
    diary: ['kind', 'date', 'text', 'moodLabel'],
    'diary-edit': ['kind', 'id', 'date', 'text', 'expectedText', 'expectedDate', 'expectedMoodLabel', 'moodLabel'],
    review: ['kind', 'period', 'date', 'text'],
    promise: ['kind', 'text', 'dueAt'],
    schedule: ['kind', 'wakeHour', 'sleepHour', 'note', 'blocks'],
    dayplan: ['kind', 'date', 'title', 'mood', 'items', 'dayType', 'hint'],
  }
  if (!Object.hasOwn(allowed, rawInput.kind)) {
    throw new ToolArgsError([
      `companion life: invalid command fields (unsupported kind "${rawInput.kind}"; allowed kinds: ${Object.keys(allowed).join(', ')})`,
    ])
  }
  const unexpected = Object.keys(normalized).filter(key => !allowed[rawInput.kind].includes(key))
  if (unexpected.length > 0) {
    throw new ToolArgsError([
      `companion life: invalid command fields (unexpected for kind "${rawInput.kind}": ${unexpected.join(', ')}; allowed: ${allowed[rawInput.kind].join(', ')})`,
    ])
  }
  const input: ModelCommand = {
    kind: rawInput.kind,
    ...pickDefined({
      date: optString(normalized, 'date', 'command.'),
      text: optString(normalized, 'text', 'command.'),
      moodLabel: optString(normalized, 'moodLabel', 'command.'),
      id: optString(normalized, 'id', 'command.'),
      expectedText: optString(normalized, 'expectedText', 'command.'),
      expectedDate: optString(normalized, 'expectedDate', 'command.'),
      expectedMoodLabel: optString(normalized, 'expectedMoodLabel', 'command.'),
      period: optEnum(normalized, 'period', ['daily', 'weekly', 'monthly'] as const, 'command.'),
      dueAt: optDueAt(normalized, 'dueAt', 'command.'),
      wakeHour: optNumber(normalized, 'wakeHour', 'command.'),
      sleepHour: optNumber(normalized, 'sleepHour', 'command.'),
      note: optString(normalized, 'note', 'command.'),
      blocks: rawInput.blocks,
      title: optString(normalized, 'title', 'command.'),
      mood: optString(normalized, 'mood', 'command.'),
      items: rawInput.items,
      dayType: optString(normalized, 'dayType', 'command.'),
      hint: optString(normalized, 'hint', 'command.'),
    }),
  }
  switch (input.kind) {
    case 'diary': {
      const date = assertLifeDate(required(input.date, 'date', input.kind), 'date')
      const text = assertLifeText(required(input.text, 'text', input.kind), 2000, 'text')
      const moodLabel = input.moodLabel === undefined ? undefined : assertLifeText(input.moodLabel, 128, 'moodLabel', true)
      return { kind: input.kind, date, text, ...pickDefined({ moodLabel }) }
    }
    case 'diary-edit': {
      const id = assertLifeText(required(input.id, 'id', input.kind), 256, 'id')
      const date = assertLifeDate(required(input.date, 'date', input.kind), 'date')
      const text = assertLifeText(required(input.text, 'text', input.kind), 2000, 'text')
      const expectedText = required(input.expectedText, 'expectedText', input.kind)
      const moodLabel = input.moodLabel === undefined ? undefined : assertLifeText(input.moodLabel, 128, 'moodLabel', true)
      return {
        kind: input.kind, id, date, text, expectedText,
        ...pickDefined({ expectedDate: input.expectedDate, expectedMoodLabel: input.expectedMoodLabel, moodLabel }),
      }
    }
    case 'review': {
      const date = assertLifeDate(required(input.date, 'date', input.kind), 'date')
      const text = assertLifeText(required(input.text, 'text', input.kind), 4000, 'text')
      return { kind: input.kind, period: required(input.period, 'period', input.kind), date, text }
    }
    case 'promise': {
      const text = assertLifeText(required(input.text, 'text', input.kind), 300, 'text')
      return { kind: input.kind, text, ...pickDefined({ dueAt: input.dueAt }) }
    }
    case 'schedule': {
      const wakeHour = required(input.wakeHour, 'wakeHour', input.kind)
      const sleepHour = required(input.sleepHour, 'sleepHour', input.kind)
      const note = input.note ?? ''
      const blocks = assertScheduleBounds(wakeHour, sleepHour, note, input.blocks)
      return { kind: input.kind, wakeHour, sleepHour, note, ...pickDefined({ blocks }) }
    }
    case 'dayplan': {
      const date = assertLifeDate(required(input.date, 'date', input.kind), 'date')
      const title = assertLifeText(input.title ?? '', 80, 'title', true)
      const mood = assertLifeText(input.mood ?? '', 40, 'mood', true)
      const dayType = input.dayType === undefined ? undefined : assertLifeText(input.dayType, 80, 'dayType', true)
      const hint = input.hint === undefined ? undefined : assertLifeText(input.hint, 2000, 'hint', true)
      const items = assertDayplanItems(required(input.items, 'items', input.kind))
      return {
        kind: input.kind, date, title, mood,
        items: items.map(item => ({
          start: item.start, end: item.end, activity: item.activity,
          location: item.location ?? '虚拟小屋', detail: item.detail ?? '', with: item.with ?? '',
        })),
        ...pickDefined({ dayType, hint }),
      }
    }
  }
}

function isEnabled(command: Exclude<LifeCommand, { kind: 'settings' | 'promise-status' | 'promise-remove' }>, settings: LifeOverview['settings']): boolean {
  switch (command.kind) {
    case 'diary': case 'diary-edit': return settings.diaryEnabled
    case 'review': return settings.reviewEnabled
    case 'promise': return settings.promiseEnabled
    case 'schedule': return settings.scheduleEnabled
    case 'dayplan': return settings.dayplanEnabled
  }
}

function verifiedTurnMessageText(agent: Agent, event: SessionEvent): string | undefined {
  if (event.type !== 'user/message') return undefined
  const sourceKind: string = event.data.source.kind
  if (sourceKind === 'user') {
    return event.data.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
  }
  const verifiedPet = verifiedPetTextForEvent(agent, event)
  if (verifiedPet !== undefined) return verifiedPet
  return verifiedVoiceTextForEvent(agent, event)
}

function sourceForTurn(
  agent: Agent, events: readonly SessionEvent[], callId: string,
): { turn?: number; texts: string[]; messages: { id: string; text: string }[] } {
  const call = events.findLast(event => event.type === 'tool/call' && event.data.callId === callId)
  if (call?.type !== 'tool/call' || !agent.session.isOwnSeq(call.seq)) return { texts: [], messages: [] }
  const start = events.findLast(event => event.type === 'turn/start' && event.data.turn === call.data.turn
    && agent.session.isOwnSeq(event.seq) && event.seq < call.seq)
  if (start === undefined) return { texts: [], messages: [] }
  const messages: { id: string; text: string }[] = []
  for (const event of events) {
    if (event.type !== 'user/message' || !agent.session.isOwnSeq(event.seq)) continue
    if (event.seq <= start.seq || event.seq >= call.seq) continue
    const text = verifiedTurnMessageText(agent, event)
    if (text === undefined) continue
    messages.push({ id: event.data.id, text })
  }
  return { turn: call.data.turn, texts: messages.map(message => message.text), messages }
}

/**
 * 在当前 live 根 Agent 的作用域登记生活和身体工具。
 * @param owner - Agent 作用域的工具注册上下文。
 * @param agent - 只能使用该确切 live 根 Agent。
 * @param store - 当前 Host 持有的唯一搭子存储。
 * @param publish - 成功提交后通知 UI 的回调。
 * @param lifetime - 所属 Host 的卸载信号。
 * @param generation - UI 生成授权桥；缺省时拒绝带 request_id 的写入。
 * @returns 同时注销两个工具的清理函数。
 */
export function registerLifestyleTools(
  owner: Context,
  agent: Agent,
  store: CompanionStore,
  publish: () => void,
  lifetime: AbortSignal,
  generation?: CompanionGenerationBridge,
): () => void {
  const control = (caller: Agent | undefined, signal: AbortSignal): AbortSignal => {
    const combined = AbortSignal.any([lifetime, signal])
    combined.throwIfAborted()
    if (caller !== agent || !isLiveRootAgent(owner, agent)) throw new Error('companion: only the live root Agent can use lifestyle tools')
    if (agent.session.id === 'owner-ui') throw new Error('companion: this Session identity is reserved for the owner UI')
    return combined
  }
  const life = defineTool({
    name: 'avenlo_companion_life',
    isConcurrencySafe: args => args.action === 'get',
    timeoutMs: 30_000,
    description: '读取本会话和主人界面可见的有界角色生活资料，或显式保存模拟日记、复盘、承诺、作息和日程（仅用于搭子模拟生活；口头承诺用 promise；需到点闹钟提醒的日常待办用 avenlo_companion_todo，勿用 todo_write；用户长期偏好与事实请用 avenlo_memory_remember）。get 可选日期、日/周/月周期及分页；不传日期和周期时读取近期资料。角色内容是模拟、自述，不是用户事实或真实经历；不会改变生活设置。request_id 仅由生活页面的真实生成请求提供。',
    parameters: {
      action: { type: 'string', required: true, enum: ['get', 'write'], description: '操作类型：get 读取生活资料（配合可选 date/period/offset/limit）；write 写入记录（仅传 command，勿在顶层传 date）。' },
      request_id: { type: 'string', description: '仅由生活页面真实生成请求提供，普通对话写入请省略。' },
      command: commandSchema,
      date: { type: 'string', examples: ['2026-11-13'], description: '仅读取：目标日期 YYYY-MM-DD；提供日期但未提供周期时按日读取。' },
      period: { type: 'string', enum: ['daily', 'weekly', 'monthly'], description: '仅读取：按日、ISO 周或自然月选择；未给日期时以当前日期定位。' },
      offset: { type: 'integer', description: '仅读取：分页偏移量，从 0 开始。' },
      limit: { type: 'integer', description: '仅读取：每类记录最多返回 1 至 20 项。' },
      itemOffset: { type: 'integer', description: '仅读取：显式日期的日视图中，日程子项的分页偏移量，从 0 开始。' },
      itemLimit: { type: 'integer', description: '仅读取：显式日期的日视图中，日程子项每页 1 至 20 项。' },
    }, output: lifeOutput,
    async execute(rawArgs, exec) {
      const signal = control(exec.agent, exec.signal), day = localDay()
      const normalizedKeys = normalizeAliasedRecord(rawArgs, TOP_KEY_ALIASES, 'top-level')
      const allowedTop = ['action', 'request_id', 'command', 'date', 'period', 'offset', 'limit', 'itemOffset', 'itemLimit']
      const unknownTop = Object.keys(normalizedKeys).filter(key => !allowedTop.includes(key))
      if (unknownTop.length > 0) {
        throw new ToolArgsError([`companion life: 不支持的参数字段 ${unknownTop.join(', ')}（可用：${allowedTop.join(', ')}）`])
      }
      const requestId = optString(normalizedKeys, 'request_id', '')
      const itemOffset = optNumber(normalizedKeys, 'itemOffset', '')
      const itemLimit = optNumber(normalizedKeys, 'itemLimit', '')
      if (rawArgs.action === 'get') {
        if (Object.hasOwn(normalizedKeys, 'command') || Object.hasOwn(normalizedKeys, 'request_id')) {
          throw new ToolArgsError(['companion life: get does not take a command'])
        }
        const query: LifeReadQuery = pickDefined({
          date: rawArgs.date, period: rawArgs.period, offset: rawArgs.offset, limit: rawArgs.limit,
          itemOffset, itemLimit,
        })
        const sessionId = agent.session.id
        const rawOverview = store.lifeOverview(lifeReadAnchor(day, query))
        const sessionLens = readMemorySessionLens(owner, sessionId)
        const isIsolated = isPersonalHistoryIsolatedLens(sessionLens)
        const isIncognito = sessionLens === 'incognito'
        const scopedOverview: LifeOverview = isIsolated
          ? {
            ...rawOverview,
            diary: rawOverview.diary.filter(row => row.source === sessionId),
            reviews: rawOverview.reviews.filter(row => row.meta['source'] === sessionId),
            promises: rawOverview.promises.filter(row => row.source === sessionId && row.conversation === sessionId),
            ...(isIncognito
              ? {
                schedule: rawOverview.schedule.source === sessionId
                  ? rawOverview.schedule
                  : { ...rawOverview.schedule, note: '', blocks: [] },
                today: rawOverview.today?.source === sessionId ? rawOverview.today : null,
                tomorrow: rawOverview.tomorrow?.source === sessionId ? rawOverview.tomorrow : null,
                history: rawOverview.history.filter(plan => plan.source === sessionId),
              }
              : {}),
          }
          : rawOverview
        return { result: JSON.stringify(projectLifeForModel(scopedOverview, sessionId, day, query)) }
      }
      assertNotInPlanMode(owner, agent, 'life')
      const action: unknown = rawArgs.action
      if (action !== 'write' || ['date', 'period', 'offset', 'limit', 'itemOffset', 'itemLimit'].some(key => Object.hasOwn(normalizedKeys, key))) {
        throw new ToolArgsError(['companion life: write does not take read query fields（请将 date 放入 command 对象内）'])
      }
      const command = commandFromModel(required(rawArgs.command, 'command'))
      if (!isEnabled(command, store.lifeOverview(day).settings)) throw new Error('companion life: this feature is disabled by the owner')
      const sessionId = agent.session.id
      const isIsolated = isPersonalHistoryIsolatedLens(readMemorySessionLens(owner, sessionId))
      const source = await inspectCompanionSession(agent, signal, (events) => {
        const evidence = sourceForTurn(agent, events, exec.rootCallId)
        const candidates = collectLifeCommandTexts(command)
        if (candidates.length > 0) {
          checkRetentionConsent(evidence.texts)
          checkNoCredentialRetention([...evidence.texts, ...candidates])
        }
        if (requestId === undefined) generation?.checkOrdinaryWrite(agent, command, evidence.turn, evidence.messages, events)
        return evidence
      })
      const approval = requestId === undefined ? {} : required(generation, 'generation bridge').authorize(agent, requestId, command, signal, source.turn)
      const beforeDiaryIds = command.kind === 'diary'
        ? new Set(store.lifeOverview(command.date).diary.map(entry => entry.id))
        : undefined
      const beforePromiseIds = command.kind === 'promise'
        ? new Set(store.lifeOverview(day).promises.map(entry => entry.id))
        : undefined
      try {
        await store.applyLife(command, {
          human: false,
          sessionId,
          ...(isIsolated ? { isolatedRoot: true } : (requestId === undefined ? { verifiedNonIsolatedRoot: true } : {})),
          ...pickDefined({ turn: source.turn }),
          ...approval,
        }, signal)
      } catch (error: unknown) {
        if (
          command.kind === 'diary-edit'
          && error instanceof Error
          && (error.message.includes('expectedDate') || error.message.includes('expectedMoodLabel'))
        ) {
          throw new ToolArgsError([error.message])
        }
        throw error
      }
      let savedId: string | undefined
      if (command.kind === 'diary-edit') {
        savedId = command.id
      } else if (command.kind === 'diary' && beforeDiaryIds !== undefined) {
        const trimmedText = command.text.trim()
        const entries = store.lifeOverview(command.date).diary
        savedId = (
          entries.find(entry => !beforeDiaryIds.has(entry.id) && entry.date === command.date && entry.text === trimmedText)
          ?? entries.find(entry => !beforeDiaryIds.has(entry.id) && entry.date === command.date)
        )?.id
      } else if (command.kind === 'promise' && beforePromiseIds !== undefined) {
        const trimmedText = command.text.trim()
        const entries = store.lifeOverview(day).promises
        savedId = (
          entries.findLast(entry => !beforePromiseIds.has(entry.id) && entry.text === trimmedText)
          ?? entries.findLast(entry => !beforePromiseIds.has(entry.id))
          ?? entries.findLast(entry =>
            entry.status === 'pending'
            && entry.text === trimmedText
            && (isIsolated ? entry.conversation === sessionId : (entry.conversation === '' || entry.source === sessionId)))
        )?.id
      }
      publish()
      if (requestId !== undefined) {
        generation?.notifyScheduledCommit(requestId, agent.session.id, command.kind)
      }
      return {
        result: JSON.stringify({
          saved: true,
          simulated: true,
          nature: 'role-self-report',
          truth: 'simulation_not_user_fact_or_real_experience',
          kind: command.kind,
          ...pickDefined({ id: savedId }),
        }),
      }
    },
  })
  const body = defineTool({
    name: 'avenlo_companion_body',
    isConcurrencySafe: args => args.action === 'get',
    timeoutMs: 15_000,
    description: '读取或显式操作搭子的模拟身体；状态不代表用户健康、真实经历或事实。边界：查看或互动模拟身体/周期/递质状态（get/comfort/annoy/calm/reroll）用本工具；记录搭子自己吃饭/喝水/睡眠/熬夜的生理节律事件改用 avenlo_companion_vitals。只支持读取、安抚、惹怒、平复、重抽，不接受自定义增量或身体配置。',
    parameters: { action: { type: 'string', required: true, enum: ['get', 'comfort', 'annoy', 'calm', 'reroll'], description: '操作类型：get 查看状态 / comfort 安抚 / annoy 惹怒 / calm 平复 / reroll 重抽模拟症状。' } }, output: bodyOutput,
    async execute(args, exec) {
      const signal = control(exec.agent, exec.signal)
      const rawBody: Record<string, unknown> = { ...args }
      const unknownBody = Object.keys(rawBody).filter(key => rawBody[key] !== undefined && key !== 'action')
      if (unknownBody.length > 0) {
        throw new ToolArgsError([`companion body: 不支持的参数字段 ${unknownBody.join(', ')}（可用：action）`])
      }
      const capture = () => {
        const now = Date.now(), day = localDay(now)
        return { day, capturedAt: new Date(now).toISOString(), view: store.bodyOverview(day.slice(0, 7), day) }
      }
      const before = capture()
      let outcome: BodyActionOutcome | undefined
      if (args.action !== 'get') {
        assertNotInPlanMode(owner, agent, 'body')
        if (!before.view.config.enabled) throw new Error('companion body: simulation is disabled by the owner')
        outcome = await store.actBody(args.action, before.day, signal, agent.session.id)
        publish()
      }
      const isIncognito = readMemorySessionLens(owner, agent.session.id) === 'incognito'
      const sanitizeBodyView = (view: BodyOverview): BodyOverview => isIncognito
        ? { ...view, config: { ...view.config, note: '', alwaysPrompt: '', extraPrompt: '' } }
        : view
      const result = args.action === 'get' ? before : capture()
      return {
        result: JSON.stringify({
          ...projectBodyForModel(sanitizeBodyView(result.view), result.capturedAt),
          ...pickDefined({ saved: args.action === 'get' ? undefined : true, outcome }),
        }),
      }
    },
  })
  const lifeTool = {
    ...life,
    ...(life.isConcurrencySafe === undefined
      ? {}
      : { isConcurrencySafe: (args: unknown) => life.isConcurrencySafe?.(coerceLifeDueAtArgs(args)) ?? false }),
    execute: (rawArgs: unknown, exec: Parameters<typeof life.execute>[1]) => life.execute(coerceLifeDueAtArgs(rawArgs), exec),
  }
  const removeLife = owner.tools.register(lifeTool)
  let removeBody: () => void
  try { removeBody = owner.tools.register(body) } catch (error) { removeLife(); throw error }
  return () => { removeBody(); removeLife() }
}
