/** 角色生活和身体操作只通过确切的根 Agent 进入同一 CompanionStore。 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { checkNoCredentialRetention, checkRetentionConsent } from './growth-retention.ts'
import { lifeReadAnchor, projectBodyForModel, projectLifeForModel } from './context.ts'
import type { LifeReadQuery } from './context.ts'
import type { CompanionGenerationBridge } from './generation.ts'
import { inspectCompanionSession } from './session-evidence.ts'
import type { DayPlan, LifeCommand, LifeOverview } from './life.ts'
import type { CompanionStore } from './store.ts'
import { renderCompanionBodyOutput, renderCompanionLifeOutput } from './tool-render.ts'
import type { BodyActionOutcome } from './types.ts'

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
  start: { type: 'string', required: true, description: '开始时间，例如 09:00。' },
  end: { type: 'string', required: true, description: '结束时间，例如 10:00，允许 24:00。' },
  activity: { type: 'string', required: true }, location: { type: 'string', required: true },
  detail: { type: 'string', required: true }, with: { type: 'string', required: true },
} } as const
const commandSchema = { type: 'object', additionalProperties: false,
  description: '按 kind 提供相应字段：diary 需 date/text；diary-edit 需 id/date/text/expectedText；review 需 period/date/text；promise 需 text；promise-status 需 id/status；promise-remove 需 id；schedule 需 wakeHour/sleepHour/note；dayplan 需 date/title/mood/items。',
  properties: {
    kind: { type: 'string', required: true, enum: ['diary', 'diary-edit', 'review', 'promise', 'promise-status', 'promise-remove', 'schedule', 'dayplan'] },
    date: { type: 'string', description: '角色产物日期 YYYY-MM-DD。' },
    text: { type: 'string', description: '模拟角色文本，不是用户事实、真实经历或凭据。' },
    moodLabel: { type: 'string', description: '日记的模拟心情，可省略。' },
    id: { type: 'string', description: '已有日记或承诺的稳定身份。' },
    expectedText: { type: 'string', description: '编辑日记前已读取的原文；变化时拒绝。' },
    period: { type: 'string', enum: ['daily', 'weekly', 'monthly'] },
    dueAt: { type: 'number', description: '模拟承诺到期时间，Unix 毫秒；不设置可省略。' },
    status: { type: 'string', enum: ['done', 'missed'] },
    wakeHour: { type: 'number', description: '模拟起床小时，0 至小于 24。' },
    sleepHour: { type: 'number', description: '模拟入睡小时，0 至 24。' },
    note: { type: 'string', description: '模拟作息说明，可以为空。' },
    blocks: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
      start: { type: 'number', required: true }, end: { type: 'number', required: true }, text: { type: 'string', required: true },
    } } },
    title: { type: 'string', description: '模拟日程标题，可以为空。' },
    mood: { type: 'string', description: '模拟日程心情，可以为空。' },
    items: { type: 'array', items: itemSchema },
    dayType: { type: 'string' }, hint: { type: 'string' },
  },
} as const

type ModelCommand = {
  kind: Exclude<LifeCommand['kind'], 'settings'>
  date?: string
  text?: string
  moodLabel?: string
  id?: string
  expectedText?: string
  period?: 'daily' | 'weekly' | 'monthly'
  dueAt?: number
  status?: 'done' | 'missed'
  wakeHour?: number
  sleepHour?: number
  note?: string
  blocks?: { start: number; end: number; text: string }[]
  title?: string
  mood?: string
  items?: DayPlan['items']
  dayType?: string
  hint?: string
}

function required<T>(value: T | undefined, field: string): T {
  if (value === undefined) throw new Error(`companion life: missing ${field}`)
  return value
}

/** Disallow fields for a different operation even though the shared schema describes all operations. */
function commandFromModel(input: ModelCommand): Exclude<LifeCommand, { kind: 'settings' }> {
  const allowed: Record<ModelCommand['kind'], readonly string[]> = {
    diary: ['kind', 'date', 'text', 'moodLabel'],
    'diary-edit': ['kind', 'id', 'date', 'text', 'expectedText', 'moodLabel'],
    review: ['kind', 'period', 'date', 'text'], promise: ['kind', 'text', 'dueAt'],
    'promise-status': ['kind', 'id', 'status'], 'promise-remove': ['kind', 'id'],
    schedule: ['kind', 'wakeHour', 'sleepHour', 'note', 'blocks'],
    dayplan: ['kind', 'date', 'title', 'mood', 'items', 'dayType', 'hint'],
  }
  if (!Object.hasOwn(allowed, input.kind)) {
    throw new Error(
      `companion life: invalid command fields (unsupported kind "${String(input.kind)}"; allowed kinds: ${Object.keys(allowed).join(', ')})`,
    )
  }
  const unexpected = Object.keys(input).filter(key => !allowed[input.kind].includes(key))
  if (unexpected.length > 0) {
    throw new Error(
      `companion life: invalid command fields (unexpected for kind "${input.kind}": ${unexpected.join(', ')}; allowed: ${allowed[input.kind].join(', ')})`,
    )
  }
  switch (input.kind) {
    case 'diary': return { kind: input.kind, date: required(input.date, 'date'), text: required(input.text, 'text'), ...input.moodLabel === undefined ? {} : { moodLabel: input.moodLabel } }
    case 'diary-edit': return { kind: input.kind, id: required(input.id, 'id'), date: required(input.date, 'date'), text: required(input.text, 'text'), expectedText: required(input.expectedText, 'expectedText'), ...input.moodLabel === undefined ? {} : { moodLabel: input.moodLabel } }
    case 'review': return { kind: input.kind, period: required(input.period, 'period'), date: required(input.date, 'date'), text: required(input.text, 'text') }
    case 'promise': return { kind: input.kind, text: required(input.text, 'text'), ...input.dueAt === undefined ? {} : { dueAt: input.dueAt } }
    case 'promise-status': return { kind: input.kind, id: required(input.id, 'id'), status: required(input.status, 'status') }
    case 'promise-remove': return { kind: input.kind, id: required(input.id, 'id') }
    case 'schedule': return { kind: input.kind, wakeHour: required(input.wakeHour, 'wakeHour'), sleepHour: required(input.sleepHour, 'sleepHour'), note: required(input.note, 'note'), ...input.blocks === undefined ? {} : { blocks: input.blocks } }
    case 'dayplan': return { kind: input.kind, date: required(input.date, 'date'), title: required(input.title, 'title'), mood: required(input.mood, 'mood'), items: required(input.items, 'items'), ...input.dayType === undefined ? {} : { dayType: input.dayType }, ...input.hint === undefined ? {} : { hint: input.hint } }
  }
}

function localDay(now = new Date(Date.now())): string {
  return `${String(now.getFullYear()).padStart(4, '0')}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
}

function isEnabled(command: Exclude<LifeCommand, { kind: 'settings' }>, settings: LifeOverview['settings']): boolean {
  switch (command.kind) {
    case 'diary': case 'diary-edit': return settings.diaryEnabled
    case 'review': return settings.reviewEnabled
    case 'promise': case 'promise-status': case 'promise-remove': return settings.promiseEnabled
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
  const messageId = typeof event.data.id === 'string' && event.data.id.length > 0 ? String(event.data.id) : undefined
  if (messageId === undefined) return undefined
  if (sourceKind === 'avenlo-pet' && !('principal' in event.data.source && event.data.source.principal !== undefined)) {
    const verified = agent.ctx.get('avenloPetPresence')?.verifiedPetTextForMessage?.(agent.session.id, messageId)?.trim()
    return verified !== undefined && verified.length > 0 ? verified : undefined
  }
  if (sourceKind === 'avenlo-voice') {
    const verified = agent.ctx.get('avenloVoicePresence')?.verifiedAsrTextForMessage?.(agent.session.id, messageId)?.trim()
    return verified !== undefined && verified.length > 0 ? verified : undefined
  }
  return undefined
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

function retentionTexts(command: Exclude<LifeCommand, { kind: 'settings' }>): string[] {
  switch (command.kind) {
    case 'diary': case 'diary-edit': return [command.text, command.moodLabel ?? '']
    case 'review': case 'promise': return [command.text]
    case 'schedule': return [command.note, ...(command.blocks ?? []).map(block => block.text)]
    case 'dayplan': return [command.title, command.mood, command.dayType ?? '', command.hint ?? '', ...command.items.flatMap(item => [item.activity, item.location, item.detail, item.with])]
    case 'promise-status': case 'promise-remove': return []
  }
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
    const agents = owner.get('agents')
    if (caller !== agent || agents?.get(agent.id) !== agent || !agents.roots().includes(agent)) throw new Error('companion: only the live root Agent can use lifestyle tools')
    if (agent.session.id === 'owner-ui') throw new Error('companion: this Session identity is reserved for the owner UI')
    return combined
  }
  const life = defineTool({
    name: 'avenlo_companion_life',
    planAccess: args => args.action === 'get' ? 'read' : undefined,
    isConcurrencySafe: args => args.action === 'get',
    timeoutMs: 30_000,
    description: '读取本会话和主人界面可见的有界角色生活资料，或显式保存模拟日记、复盘、承诺、作息和日程。get 可选日期、日/周/月周期及分页；不传日期和周期时读取近期资料。角色内容是模拟、自述，不是用户事实或真实经历；不会改变生活设置。request_id 仅由生活页面的真实生成请求提供。',
    parameters: {
      action: { type: 'string', required: true, enum: ['get', 'write'] }, request_id: { type: 'string' }, command: commandSchema,
      date: { type: 'string', description: '仅读取：目标日期 YYYY-MM-DD；提供日期但未提供周期时按日读取。' },
      period: { type: 'string', enum: ['daily', 'weekly', 'monthly'], description: '仅读取：按日、ISO 周或自然月选择；未给日期时以当前日期定位。' },
      offset: { type: 'integer', description: '仅读取：分页偏移量，从 0 开始。' },
      limit: { type: 'integer', description: '仅读取：每类记录最多返回 1 至 20 项。' },
      itemOffset: { type: 'integer', description: '仅读取：显式日期的日视图中，日程子项的分页偏移量，从 0 开始。' },
      itemLimit: { type: 'integer', description: '仅读取：显式日期的日视图中，日程子项每页 1 至 20 项。' },
    }, output: lifeOutput,
    async execute(args, exec) {
      const signal = control(exec.agent, exec.signal), day = localDay()
      if (Object.keys(args).some(key => !['action', 'request_id', 'command', 'date', 'period', 'offset', 'limit', 'itemOffset', 'itemLimit'].includes(key))) throw new Error('companion life: invalid arguments')
      if (args.action === 'get') {
        if (Object.hasOwn(args, 'command') || Object.hasOwn(args, 'request_id')) throw new Error('companion life: get does not take a command')
        const query: LifeReadQuery = {
          ...args.date === undefined ? {} : { date: args.date },
          ...args.period === undefined ? {} : { period: args.period },
          ...args.offset === undefined ? {} : { offset: args.offset },
          ...args.limit === undefined ? {} : { limit: args.limit },
          ...args.itemOffset === undefined ? {} : { itemOffset: args.itemOffset },
          ...args.itemLimit === undefined ? {} : { itemLimit: args.itemLimit },
        }
        return { result: JSON.stringify(projectLifeForModel(store.lifeOverview(lifeReadAnchor(day, query)), agent.session.id, day, query)) }
      }
      const action: unknown = args.action
      if (action !== 'write' || ['date', 'period', 'offset', 'limit', 'itemOffset', 'itemLimit'].some(key => Object.hasOwn(args, key))) {
        throw new Error('companion life: write does not take read query fields')
      }
      const command = commandFromModel(required(args.command, 'command'))
      if (!isEnabled(command, store.lifeOverview(day).settings)) throw new Error('companion life: this feature is disabled by the owner')
      const source = await inspectCompanionSession(agent, signal, (events) => {
        const evidence = sourceForTurn(agent, events, exec.rootCallId)
        const candidates = retentionTexts(command)
        if (candidates.length > 0) {
          checkRetentionConsent(evidence.texts)
          checkNoCredentialRetention([...evidence.texts, ...candidates])
        }
        if (args.request_id === undefined) generation?.checkOrdinaryWrite(agent, command, evidence.turn, evidence.messages, events)
        return evidence
      })
      const approval = args.request_id === undefined ? {} : required(generation, 'generation bridge').authorize(agent, args.request_id, command, signal, source.turn)
      await store.applyLife(command, {
        human: false,
        sessionId: agent.session.id,
        ...source.turn === undefined ? {} : { turn: source.turn },
        ...approval,
      }, signal)
      publish()
      if (args.request_id !== undefined) {
        generation?.notifyScheduledCommit(args.request_id, agent.session.id, command.kind)
      }
      return { result: JSON.stringify({ saved: true, simulated: true, nature: 'role-self-report', truth: 'simulation_not_user_fact_or_real_experience', kind: command.kind }) }
    },
  })
  const body = defineTool({
    name: 'avenlo_companion_body',
    planAccess: args => args.action === 'get' ? 'read' : undefined,
    isConcurrencySafe: args => args.action === 'get',
    timeoutMs: 15_000,
    description: '读取或显式操作搭子的模拟身体；状态不代表用户健康、真实经历或事实。只支持读取、安抚、惹怒、平复、重抽，不接受自定义增量或身体配置。',
    parameters: { action: { type: 'string', required: true, enum: ['get', 'comfort', 'annoy', 'calm', 'reroll'] } }, output: bodyOutput,
    async execute(args, exec) {
      const signal = control(exec.agent, exec.signal)
      if (Object.keys(args).some(key => key !== 'action')) throw new Error('companion body: invalid arguments')
      const capture = () => {
        const now = new Date(Date.now()), day = localDay(now)
        return { day, capturedAt: now.toISOString(), view: store.bodyOverview(day.slice(0, 7), day) }
      }
      const before = capture()
      let outcome: BodyActionOutcome | undefined
      if (args.action !== 'get') {
        if (!before.view.config.enabled) throw new Error('companion body: simulation is disabled by the owner')
        outcome = await store.actBody(args.action, before.day, signal, agent.session.id)
        publish()
      }
      const result = args.action === 'get' ? before : capture()
      return {
        result: JSON.stringify({
          ...projectBodyForModel(result.view, result.capturedAt),
          ...args.action === 'get' ? {} : { saved: true, outcome },
        }),
      }
    },
  })
  const deferral = owner.get('avenloToolDeferral')
  const registerOne = (definition: typeof life | typeof body): () => void => typeof deferral?.registerAgentTool === 'function'
    ? deferral.registerAgentTool(agent, definition, {
      category: 'companion',
      keywords: ['搭子', '生活', '日记', '复盘', '承诺', '作息', '日程', '身体', 'companion', 'life', 'body', 'schedule'],
    })
    : owner.tools.register(definition)
  const removeLife = registerOne(life)
  let removeBody: () => void
  try { removeBody = registerOne(body) } catch (error) { removeLife(); throw error }
  return () => { removeBody(); removeLife() }
}
