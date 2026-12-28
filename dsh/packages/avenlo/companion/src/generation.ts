/** 用户在原根会话发起角色生成的 Host 授权桥。 */
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AuxiliaryModel, { type AuxiliarySlot } from '@deepseek-ai/dsh-auxiliary-model'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { lifeReadAnchor, projectBodyForModel, projectLifeForModel, renderTaskContexts, resolveLifeRange } from './context.ts'
import type { LifeReadQuery, TaskContextRequest, TaskContextView } from './context.ts'
import { formatDailyCrossSurfacePromptBlocks, readDailyCrossSurfaceDigest } from './daily-cross-surface-digest.ts'
import { CompanionGenerationFailure } from './generation-failure.ts'
import { calendarDate, periodKey } from './life.ts'
import type { DayPlan, DiaryEntry, HomeSchedule, LifeCommand, Review } from './life.ts'
import {
  buildGenerationWriteGuide,
  buildManualGenerationInstruction,
  buildScheduledGenerationInstruction,
  buildSilentLifeCommand,
  buildSilentSchemaHint,
  buildSilentSystemPrompt,
  clipBoundedText,
  createSilentDispatchStats,
  EPHEMERAL_MAX_TOKENS_BY_KIND,
  extractJsonObject,
  GENERATION_KIND_NAMES,
  GROWTH_EVOLUTION_INSTRUCTION,
  readOptionalMemoryDigest,
  recordSilentDispatchUsage,
  runAuxiliaryTextCall,
  settleSilentTokenUsage,
  SILENT_MAX_TOKENS_BY_KIND,
  weekdayLabel,
  type SilentDispatchStats,
} from './generation-silent-helpers.ts'
import { probeAuxiliaryModelCapabilities } from './life-scheduler-probes.ts'
import { forecastDaySchedule, type Day8ScheduleForecast, type UserRhythm7dSummary } from './schedule-forecast.ts'
import { evaluateDayPlanQuality, formatForecastPromptBlock } from './schedule-quality.ts'
import { readLlmService } from './service-contracts.ts'
import type { CompanionStore } from './store.ts'
import type {} from './token-usage.ts'
import type { CompanionGenerationKind, GrowthEvolutionReceipt, GrowthEvolutionResult, GrowthEvolutionScope, GrowthId, GrowthRootOutcome } from './types.ts'
import {
  DEFAULT_SILENT_GENERATION_TIMEOUT_MS,
  formatHalfHourClock,
  isAgentInReadOnlyPlanMode,
  isCompanionLifeVisible,
  isCompanionPromiseVisible,
  isLiveRootAgent,
  isSafeRoleText,
  listLiveRootAgents,
  localDay,
  pickDefined,
  raceAbortSignal,
  readMemorySessionLens,
  resolvePositiveTimeoutMs,
} from './shared.ts'

export { CompanionGenerationFailure }

/**
 * 检查目标根 Agent 当前是否具备可用的模型路由与无受限通道（非计划模式）。
 * @param ctx - 插件宿主上下文。
 * @param agent - 待核查的根 Agent。
 * @param signal - 可选异步查询取消信号。
 * @returns 模型与生成通道均可用时返回 true，否则返回 false。
 */
export async function isAgentModelAvailable(ctx: Context, agent: Agent, signal?: AbortSignal): Promise<boolean> {
  if (isAgentInReadOnlyPlanMode(ctx, agent)) return false
  const options: unknown = agent.options
  if (typeof options !== 'object' || options === null) return false
  const provider = 'provider' in options ? options.provider : undefined
  const model = 'model' in options ? options.model : undefined
  if (typeof provider !== 'string' || provider.trim().length === 0) return false
  if (typeof model !== 'string' || model.trim().length === 0) return false
  const llm = readLlmService(agent.ctx) ?? readLlmService(ctx)
  if (llm === undefined) return false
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
      await Promise.resolve(llm.resolveModelInfo(provider, model, signal))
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
const names = GENERATION_KIND_NAMES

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
  const chineseOperation = new RegExp(
    '^(?:(?:请(?:你)?|麻烦(?:你)?|帮我)\\s*)?(?:(?:另外|再|同时|顺便)\\s*)?'
    + '(保存|写入|写|记录|追加|添加|新建|创建|更新|修改|编辑|删除|移除|完成|兑现|履行|标记|撤销|撤回|恢复|重开)',
    'iu',
  )
  const englishOperation = new RegExp(
    '^(?:please\\s+)?(?:also\\s+)?'
    + '(save|write|record|add|create|update|edit|delete|remove|complete|fulfill|mark|undo|revert|reopen)\\b',
    'iu',
  )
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
      const pending = /撤回|撤销|恢复待办|改回待办|重开|重新打开|待完成|\b(?:pending|reopen|undo|revert)\b/iu.test(instruction)
      if (/^(?:完成|兑现|履行|complete|fulfill)$/iu.test(verb)) return command.status === 'done' && !missed && !pending
      if (/^(?:撤销|撤回|恢复|重开|undo|revert|reopen)$/iu.test(verb)) return command.status === 'pending'
      if (!/^(?:标记|mark)$/iu.test(verb)) return false
      if (command.status === 'missed') return missed
      if (command.status === 'pending') return pending
      return !missed && !pending && /完成|兑现|履行|\b(?:done|completed?|fulfilled)\b/iu.test(instruction)
    }
    case 'review': case 'schedule': case 'dayplan': case 'settings': return creates || edits
  }
}

const MAX_DAILY_SCHEDULED_SILENT_CALLS = 24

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
  private readonly silentTimeoutMs: number
  private readonly readUserRhythm: ((targetDate: string) => UserRhythm7dSummary | undefined) | undefined
  private readonly lifeSlot: AuxiliarySlot
  private readonly trialSlot: AuxiliarySlot
  private disposed = false
  private readonly onAbort = () => { this.dispose() }

  /**
   * @param ctx - 所属 Host 上下文，用于核对 live 根 Agent。
   * @param store - 唯一角色产物拥有者。
   * @param lifetime - 所属插件卸载信号。
   * @param options - 可选静默生成超时与近 7 天脱敏节律读取器。
   */
  constructor(
    private readonly ctx: Context,
    private readonly store: CompanionStore,
    private readonly lifetime: AbortSignal,
    options: {
      readonly silentTimeoutMs?: number
      readonly readUserRhythm?: (targetDate: string) => UserRhythm7dSummary | undefined
    } = {},
  ) {
    this.silentTimeoutMs = resolvePositiveTimeoutMs(options.silentTimeoutMs, DEFAULT_SILENT_GENERATION_TIMEOUT_MS)
    this.readUserRhythm = options.readUserRhythm
    this.lifeSlot = AuxiliaryModel.bindSlot(ctx, {
      id: 'avenlo-companion-life',
      defaultModel: 'auxiliary',
      defaultEffort: 'lowest',
      label: {
        en: 'Companion life generation',
        zh: '搭子生活与日记生成',
        ja: 'コンパニオン日常生成',
        de: 'Begleiter-Alltagsgenerierung',
        es: 'Generación de vida del compañero',
        fr: 'Génération du quotidien du compagnon',
        pt: 'Geração de rotina do companheiro',
        ru: 'Генерация повседневности компаньона',
      },
    }, 'builtin')
    this.trialSlot = AuxiliaryModel.bindSlot(ctx, {
      id: 'avenlo-companion-trial',
      defaultModel: 'primary',
      defaultEffort: 'lowest',
      label: {
        en: 'Companion tone preview',
        zh: '搭子口吻试说',
        ja: 'コンパニオン口調プレビュー',
        de: 'Begleiter-Tonvorschau',
        es: 'Vista previa de tono del compañero',
        fr: 'Aperçu du ton du compagnon',
        pt: 'Prévia de tom do companheiro',
        ru: 'Предпросмотр тона компаньона',
      },
    }, 'builtin')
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
            ...pickDefined({
              notRetained: notRetained === 0 ? undefined : notRetained,
              interrupted: event.data.reason.kind === 'completed' ? undefined : (true as const),
            }),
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
    return isLiveRootAgent(this.ctx, agent) && agent.session.id === agent.id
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
    if (isAgentInReadOnlyPlanMode(this.ctx, agent)) {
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
    const promptText = options.scheduled === true
      ? buildScheduledGenerationInstruction(kind, date)
      : buildManualGenerationInstruction(kind, date)
    const message = createUserMessage({
      source: { kind: 'avenlo-companion-generation', requestId, purpose: 'generation' },
      content: [{ type: 'text', text: promptText }],
    })
    this.pending.set(requestId, {
      agent, session: agent.session, purpose: 'generation', kind, date, expected, createdAt: now, target,
      messageId: message.id, message, authorization: 'available',
      ...pickDefined({ scheduled: options.scheduled === true ? true : undefined, turn: options.claimedTurn }),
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
      scheduled: true, ...pickDefined({ signal: options?.signal, claimedTurn: options?.claimedTurn }),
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

  private async acquireScheduledBackgroundPermit(
    kind: CompanionGenerationKind,
    agent: Agent | undefined,
    signal: AbortSignal,
  ): Promise<{ readonly estimatedTokens: number; readonly reservationId?: string; readonly fallbackLocalDay?: string }> {
    const arbiter = this.ctx.get('avenloAttentionArbiter')
    if (arbiter === undefined) {
      const budgetDay = localDay(Date.now())
      if (this.dailySilentCalls.day !== budgetDay) this.dailySilentCalls = { day: budgetDay, count: 0 }
      if (this.dailySilentCalls.count >= MAX_DAILY_SCHEDULED_SILENT_CALLS) {
        throw new CompanionGenerationFailure('companion: 今日定时后台静默生成次数已达安全上限。', 'DAILY_BUDGET_EXCEEDED')
      }
      this.dailySilentCalls.count += 1
      return { estimatedTokens: 0, fallbackLocalDay: budgetDay }
    }
    const probed = await probeAuxiliaryModelCapabilities({
      ctx: this.ctx,
      slot: this.lifeSlot,
      preferredAgent: agent,
      signal,
    })
    if (!probed.ok) {
      const detail = probed.reason === 'missing-metadata'
        ? 'companion: 后台静默模型元数据缺失，已拒绝执行。'
        : probed.reason === 'resolve-failed'
          ? 'companion: 后台静默模型元数据解析失败，已拒绝执行。'
          : 'companion: 无法校验后台静默模型推理能力，已拒绝执行。'
      throw new CompanionGenerationFailure(detail, 'BACKGROUND_PERMIT_DENIED')
    }
    const estimatedTokens = EPHEMERAL_MAX_TOKENS_BY_KIND[kind]
    const lens = agent !== undefined ? readMemorySessionLens(this.ctx, agent.session.id) : 'full'
    const permit = arbiter.acquireBackgroundLlmPermit({
      kind: 'companion-life',
      allowReasoningModels: false,
      modelId: probed.modelId,
      hasReasoningCapability: probed.hasReasoningCapability,
      reasoningEfforts: probed.reasoningEfforts,
      lens,
      estimatedTokens,
    })
    if (!permit.allowed) {
      const code = permit.reason === 'daily_call_budget_exceeded' || permit.reason === 'daily_token_budget_exceeded'
        ? 'DAILY_BUDGET_EXCEEDED'
        : 'BACKGROUND_PERMIT_DENIED'
      throw new CompanionGenerationFailure(
        `companion: 后台静默生成未获 AttentionArbiter 许可（${permit.reason ?? 'denied'}）。`,
        code,
      )
    }
    return { estimatedTokens, ...pickDefined({ reservationId: permit.reservationId }) }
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
    options: { preferredAgent?: Agent; scheduled?: boolean; timeoutMs?: number } = {},
  ): Promise<{ ok: true; command: LifeCommand }> {
    this.lifetime.throwIfAborted()
    signal.throwIfAborted()
    if (this.disposed) throw new Error('companion: 角色生成桥已关闭。')
    calendarDate(date)
    const agent = options.preferredAgent
    const startedIdle = agent !== undefined
      ? (this.isLiveRoot(agent) && agent.status === 'idle')
      : listLiveRootAgents(this.ctx).every(root => root.status === 'idle')
    let activePermit = options.scheduled === true
      ? await this.acquireScheduledBackgroundPermit(kind, agent, signal)
      : undefined
    let activePrompt = ''
    let dispatchStats = createSilentDispatchStats()
    const settleScheduledPermit = (): void => {
      const permit = activePermit
      const stats = dispatchStats
      activePermit = undefined
      dispatchStats = createSilentDispatchStats()
      const arbiter = this.ctx.get('avenloAttentionArbiter')
      if (stats.attempts > 0) {
        const nowMs = Date.now()
        const settled = settleSilentTokenUsage({ kind, activePrompt, stats, nowMs })
        if (permit !== undefined && arbiter !== undefined) {
          arbiter.recordBackgroundLlmUsage(settled.arbiterBilledTokens, nowMs, permit.reservationId)
        }
        if (settled.event !== null) {
          try {
            this.ctx.emit('avenlo/token-usage-recorded', settled.event)
          } catch (emitError: unknown) {
            this.ctx.logger.debug('companion: emit token-usage-recorded skipped: %s', emitError)
          }
        }
        return
      }
      if (permit === undefined) return
      if (arbiter !== undefined && permit.reservationId !== undefined) {
        arbiter.releaseBackgroundLlmPermit?.(permit.reservationId, Date.now())
      } else if (permit.fallbackLocalDay !== undefined && this.dailySilentCalls.day === permit.fallbackLocalDay) {
        this.dailySilentCalls.count = Math.max(0, this.dailySilentCalls.count - 1)
      }
    }
    const timeoutMs = resolvePositiveTimeoutMs(options.timeoutMs, this.silentTimeoutMs)
    const startedAt = Date.now()
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    const silentCtrl = new AbortController()
    const silentJob = {
      ...pickDefined({ sessionId: agent?.session.id }),
      scheduled: options.scheduled === true, startedIdle, ctrl: silentCtrl,
    }
    this.silentJobs.add(silentJob)
    const userCancelSignal = AbortSignal.any([signal, this.lifetime, silentCtrl.signal])
    const hardAbortSignal = AbortSignal.any([this.lifetime, silentCtrl.signal, timeoutSignal])
    const combined = AbortSignal.any([signal, hardAbortSignal])
    try {
      const expected = snapshot(this.store, kind, date)
      const persona = this.store.persona()
      const current = this.store.snapshot()
      const overview = this.store.lifeOverviewSlice(date, {
        historyLimit: 7,
        historyTo: date,
        diaryLimit: 7,
        includeReviews: false,
      })
      const dayMeta = weekdayLabel(date)
      // 后台静默产物以全局共享 `visibility: 'companion-role'` 落盘，严禁混入任意空闲根会话的私有日记/约定/日程。
      const sharedSessionScope: string | undefined = undefined
      const memoryDigest = readOptionalMemoryDigest(this.ctx, Date.now(), kind)
        .filter(item => isSafeRoleText([item]))
      const safeDiaries = overview.diary.filter(entry =>
        isCompanionLifeVisible(entry.source, entry.visibility, sharedSessionScope)
        && isSafeRoleText([entry.text, entry.moodLabel]))
      const recentDiaries = safeDiaries.slice(0, 4).reverse()
        .map(entry => `${entry.date}(${entry.moodLabel || '日常'}): ${entry.text.slice(0, 120)}`)
      const safePromises = overview.promises.filter(item =>
        isCompanionPromiseVisible(item, sharedSessionScope)
        && isSafeRoleText([item.text]))
      const pendingPromises = safePromises
        .filter(item => item.status === 'pending')
        .slice(0, 5)
        .map(item => item.text)

      const recentPlanMap = new Map<string, DayPlan>()
      for (const candidate of [
        ...(kind === 'tomorrow' && overview.today !== null ? [overview.today] : []),
        ...overview.history,
      ]) {
        if (candidate.date >= date || recentPlanMap.has(candidate.date)) continue
        if (!isCompanionLifeVisible(candidate.source, candidate.visibility, sharedSessionScope)) continue
        const planTexts = [
          candidate.title,
          candidate.mood,
          candidate.hint,
          ...candidate.items.flatMap(item => [item.activity, item.location, item.detail, item.with]),
        ]
        if (!isSafeRoleText(planTexts)) continue
        recentPlanMap.set(candidate.date, candidate)
      }
      const recentPlans = [...recentPlanMap.values()]
        .sort((a, b) => b.date.localeCompare(a.date))
        .slice(0, 7)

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

      let day8Forecast: Day8ScheduleForecast | undefined
      if (kind === 'dayplan' || kind === 'tomorrow') {
        let userRhythm: UserRhythm7dSummary | undefined
        if (this.readUserRhythm !== undefined) {
          try {
            userRhythm = this.readUserRhythm(date)
          } catch (rhythmError: unknown) {
            this.ctx.logger.debug('companion: optional user rhythm forecast read skipped: %s', rhythmError)
          }
        }
        day8Forecast = forecastDaySchedule({
          targetDate: date,
          schedule: overview.schedule,
          recentPlans,
          recentDiaries: safeDiaries,
          promises: safePromises,
          memoryDigest,
          body: {
            enabled: bodyCue.config.enabled,
            phase: bodyCue.phase,
            symptoms: bodyCue.symptoms,
            energy: bodyEnergy,
            valence: bodyValence,
            irritability: bodyIrritability,
          },
          userRhythm,
        })
      }
      const wakeClock = day8Forecast?.predictedWakeClock ?? formatHalfHourClock(overview.schedule.wakeHour)
      const sleepClock = day8Forecast?.predictedSleepClock ?? formatHalfHourClock(overview.schedule.sleepHour)
      const forecastBlock = day8Forecast === undefined ? '' : `\n${formatForecastPromptBlock(day8Forecast, recentPlans)}`
      const styleCustom = clipBoundedText(persona.style.custom, 120)
      const styleSummary = `表达风格：篇幅 ${persona.style.length}，俏皮度 ${persona.style.playfulness}，主动度 ${persona.style.proactivity}${styleCustom ? `；习惯：${styleCustom}` : ''}`
      const growthTraits = current.growth
        .slice(0, 4)
        .map(trait => clipBoundedText(trait.text, 80))
        .filter(Boolean)

      const systemPrompt = buildSilentSystemPrompt({
        kind,
        personaName: persona.name,
        personaDescription: persona.description,
        styleSummary,
      })

      const schemaHint = buildSilentSchemaHint({
        kind,
        kindName: names[kind],
        dayMeta,
        moodLabel: current.mood.label,
        wakeClock,
        sleepClock,
        forecastBlock,
      })

      const prompt = [
        growthTraits.length > 0 ? `当前显性成长特质（请自然体现到日常习惯与偏好中）：\n- ${growthTraits.join('\n- ')}` : '',
        `目标日期：${date}（${dayMeta.season} · ${dayMeta.label} · ${dayMeta.rhythm}），任务：后台静默生成${names[kind]}。`,
        `当前状态：心情 ${current.mood.label}（活力${Math.round(current.mood.current.energy * 100)}%）；饥饿${Math.round(current.vitals.current.hunger * 100)}%，困倦${Math.round(current.vitals.current.sleepiness * 100)}%${bodySummaryParts.length > 0 ? `；模拟身体概览：${bodySummaryParts.join('，')}` : ''}。`,
        recentDiaries.length > 0 ? `近期日记参考（仅搭子自身模拟记录）：\n- ${recentDiaries.join('\n- ')}` : '',
        pendingPromises.length > 0 ? `待兑现约定：\n- ${pendingPromises.join('\n- ')}` : '',
        memoryDigest.length > 0 ? `用户近期真实记忆与跨会话共同经历（仅作真实参考，严禁与搭子模拟行程混写）：\n- ${memoryDigest.join('\n- ')}` : '',
        ...(kind === 'diary' || kind === 'daily' ? formatDailyCrossSurfacePromptBlocks(readDailyCrossSurfaceDigest(this.ctx, date, isSafeRoleText)) : []),
        schemaHint,
      ].filter(Boolean).join('\n\n')

      activePrompt = `${systemPrompt}\n\n${prompt}`
      const parsed = await this.requestStructuredJson(kind, systemPrompt, prompt, agent, hardAbortSignal, combined, dispatchStats)
      let command = buildSilentLifeCommand(kind, date, parsed, expected, {
        defaultHint: day8Forecast?.rationale,
      })
      // 定时后台静默生成得到合法 JSON 后单趟落盘（杜绝无条件二跑翻倍烧钱）；仅人工主动触发且质量严重退化（score < 60）时才做一次纠偏重写。
      if (command.kind === 'dayplan' && day8Forecast !== undefined && options.scheduled !== true) {
        const firstAssessment = evaluateDayPlanQuality(command, day8Forecast, recentPlans)
        const remainingMs = timeoutMs - (Date.now() - startedAt)
        if (!firstAssessment.passed && firstAssessment.score < 60 && remainingMs >= 5_000) {
          userCancelSignal.throwIfAborted()
          const retryTimeoutMs = Math.min(15_000, Math.max(5_000, Math.floor(timeoutMs / 2)), remainingMs)
          const retryHardSignal = AbortSignal.any([this.lifetime, silentCtrl.signal, AbortSignal.timeout(retryTimeoutMs)])
          const retryCombined = AbortSignal.any([signal, retryHardSignal])
          try {
            settleScheduledPermit()
            const retryPrompt = `${prompt}\n\n${firstAssessment.retryFeedback}`
            activePrompt = `${systemPrompt}\n\n${retryPrompt}`
            const retryParsed = await this.requestStructuredJson(
              kind, systemPrompt, retryPrompt, agent, retryHardSignal, retryCombined, dispatchStats,
            )
            const retryCommand = buildSilentLifeCommand(kind, date, retryParsed, expected, {
              defaultHint: day8Forecast.rationale,
            })
            if (retryCommand.kind === 'dayplan') {
              const retryAssessment = evaluateDayPlanQuality(retryCommand, day8Forecast, recentPlans)
              if (retryAssessment.score >= firstAssessment.score) {
                command = retryCommand
              }
            }
          } catch (retryError: unknown) {
            userCancelSignal.throwIfAborted()
            this.ctx.logger.debug('companion: dayplan quality retry fell back to first candidate: %s', retryError)
          } finally {
            settleScheduledPermit()
          }
        }
      }
      userCancelSignal.throwIfAborted()
      await this.store.applyLife(
        command,
        { human: false, autonomous: true, approvedOverwrite: true, expected },
        userCancelSignal,
      )
      settleScheduledPermit()
      if (options.scheduled === true && (kind === 'diary' || kind === 'dayplan' || kind === 'tomorrow')) {
        const broadcastKind: 'diary' | 'dayplan' = kind === 'diary' ? 'diary' : 'dayplan'
        for (const listener of [...this.scheduledCommitListeners]) {
          listener({ sessionId: options.preferredAgent?.session.id ?? '', kind: broadcastKind })
        }
      }
      return { ok: true, command }
    } finally {
      settleScheduledPermit()
      this.silentJobs.delete(silentJob)
    }
  }

  private async requestStructuredJson(
    kind: CompanionGenerationKind,
    system: string,
    prompt: string,
    agent: Agent | undefined,
    hardAbortSignal: AbortSignal,
    combined: AbortSignal,
    dispatchStats: SilentDispatchStats,
  ): Promise<Record<string, unknown>> {
    const tokenBudgets = SILENT_MAX_TOKENS_BY_KIND[kind]
    const rawText = await raceAbortSignal(
      runAuxiliaryTextCall({
        ctx: this.ctx,
        preferredAgent: agent,
        slot: this.lifeSlot,
        system,
        prompt,
        tokenBudgets,
        signal: combined,
        errorPrefix: 'companion: 后台生成失败',
        noModelMessage: 'companion: 当前尚未配置可用的默认模型，无法后台生成。',
        truncatedMessage: 'companion: 后台生成输出因达到 max-tokens 上限被截断，已拒绝保存不完整结果。',
        onResolvedRoute: (route) => { dispatchStats.resolvedRoute = route },
        onAttempt: () => { dispatchStats.attempts += 1 },
        onOutputText: (text) => { dispatchStats.outputChars += Array.from(text).length },
        onUsage: (usage) => { recordSilentDispatchUsage(dispatchStats, usage) },
      }),
      hardAbortSignal,
      'companion: 后台静默生成超时。',
    )
    combined.throwIfAborted()
    return extractJsonObject(rawText)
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
      const isIncognito = readMemorySessionLens(this.ctx, agent.session.id) === 'incognito'
      const preview = { ...persona, growth: isIncognito ? [] : growth.map(entry => entry.text) }
      let text: string
      try {
        text = await runAuxiliaryTextCall({
          ctx: this.ctx,
          preferredAgent: agent,
          slot: this.trialSlot,
          system: '请严格按照给定人设和口吻试说一句，只输出给用户看的试说正文。',
          prompt: `请根据以下已保存的人设和口吻试说一句，只输出给用户看的试说正文。\n\n${JSON.stringify(preview)}`,
          tokenBudgets: [512],
          signal: combined,
          errorPrefix: 'companion: 试说失败',
          noModelMessage: 'companion: 当前会话或模型暂时无法试说，请稍后重试。',
          truncatedMessage: 'companion: 当前会话或模型暂时无法试说，请稍后重试。',
        })
      } catch (error: unknown) {
        if (combined.aborted) throw error
        if (error instanceof CompanionGenerationFailure && (error.code === 'NO_DEFAULT_MODEL' || error.code === 'NO_ADAPTER')) {
          throw new Error('companion: 当前会话或模型暂时无法试说，请稍后重试。')
        }
        throw new Error('companion: 当前会话或模型暂时无法试说，请稍后重试。', { cause: error })
      }
      this.checkLive(agent, combined)
      if (text.trim() === '') {
        throw new Error('companion: 当前会话或模型暂时无法试说，请稍后重试。')
      }
      return { text }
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
    if (readMemorySessionLens(this.ctx, agent.session.id) === 'incognito') {
      throw new Error('companion: 当前会话处于无痕模式，暂停跨会话成长演化。')
    }
    if (isAgentInReadOnlyPlanMode(this.ctx, agent)) throw new Error('companion: 当前会话处于计划模式，请退出后再发起成长。')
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
    this.pending.set(requestId, {
      agent, session: agent.session, purpose: 'growth-evolution', createdAt: now, messageId: message.id,
      message, scope, budget, recorded: [], ...pickDefined({ completion }),
    })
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

    const peers = listLiveRootAgents(this.ctx).filter(
      root => root !== agent && this.isLiveRoot(root) && readMemorySessionLens(this.ctx, root.session.id) !== 'incognito',
    )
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
    return {
      added: traits.length, traits, scope, roots,
      ...pickDefined({
        notRetained: notRetained === 0 ? undefined : notRetained,
        skippedRoots: skippedRoots === 0 ? undefined : skippedRoots,
      }),
    }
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
    if (
      this.disposed
      || this.lifetime.aborted
      || signal.aborted
      || !this.isLiveRoot(agent)
      || readMemorySessionLens(this.ctx, agent.session.id) === 'incognito'
    ) return ''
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
        writeGuide: buildGenerationWriteGuide(entry.kind, entry.date, requestId),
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
