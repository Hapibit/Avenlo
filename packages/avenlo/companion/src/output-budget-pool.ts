/**
 * 跨子代理输出 Token 预算池（Output Budget Pool）。
 *
 * 解析根会话人类消息末尾的显式预算指令（如 `+500k`、`+1.5m`），按祖先会话链递归挂载子代理与 fork 子会话，
 * 基于 `session/event` 单调 `seq` 水位线幂等扣减真实 `usage.outputTokens`，在 `llm/retry-started` 时回滚
 * 失败重试前的暂扣样本，并在预算耗尽后于 `agent/pre-step` 干净阻断继续生成（零系统提示词污染、零死循环）。
 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import { lastAssistantStreamChunk, LlmError, type BuiltinLlmFailureCode, type TokenUsage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import { isRecord, lruSet } from './shared.ts'

/** 输出预算指令允许的下限（1k tokens）。 */
export const MIN_OUTPUT_BUDGET_TOKENS = 1_000

/** 输出预算指令允许的上限（100M tokens）。 */
export const MAX_OUTPUT_BUDGET_TOKENS = 100_000_000

/** 预算耗尽阻断时写入 `LlmError.code` / `turn/end` 的稳定错误码。 */
export const OUTPUT_BUDGET_EXCEEDED_CODE = 'OUTPUT_BUDGET_EXCEEDED'

const DEFAULT_MAX_POOLS = 128
const DEFAULT_MAX_LINEAGE_ENTRIES = 1024
const MAX_LINEAGE_DEPTH = 32
const MAX_ATTACHED_SESSIONS_PER_POOL = 512

const TRAILING_BUDGET_DIRECTIVE_RE = /(?:^|\s)(?:budget:\+(\d+(?:\.\d+)?)([km]?)|\+(\d+(?:\.\d+)?)([km]))\s*$/iu

/** 预算池对外暴露的不可变快照。 */
export interface OutputBudgetPoolSnapshot {
  readonly rootSessionId: string
  readonly limitTokens: number
  readonly usedTokens: number
  readonly remainingTokens: number
  readonly exhausted: boolean
  readonly attachedSessionIds: readonly string[]
  readonly updatedAt: number
}

/** 预算池状态变更通知载荷。 */
export interface OutputBudgetChangeEvent {
  readonly rootSessionId: string
  readonly snapshot: OutputBudgetPoolSnapshot | undefined
}

/** 预算池订阅回调签名。 */
export type OutputBudgetListener = (event: OutputBudgetChangeEvent) => void

/** 提供给客户端、观测端与测试消费的轻量预算池服务契约。 */
export interface OutputBudgetService {
  /**
   * 查询指定根会话或已挂载子会话所属预算池的只读快照。
   * @param sessionId - 根会话或子会话标识。
   * @returns 对应的预算池只读快照；未绑定预算池时返回 `undefined`。
   */
  getSnapshot(sessionId: string): OutputBudgetPoolSnapshot | undefined
  /**
   * 订阅预算池状态变更事件。
   * @param listener - 状态变更回调。
   * @returns 幂等退订函数。
   */
  subscribe(listener: OutputBudgetListener): () => void
  /**
   * 清理指定根会话的预算池及其挂载映射。
   * @param rootSessionId - 根会话标识。
   * @returns 是否确实存在并移除了对应预算池。
   */
  clearPool(rootSessionId: string): boolean
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    avenloOutputBudget: OutputBudgetService
  }
}

/** 轻量会话视图，同时兼容真实 DSH `Session` 与测试最小替身。 */
export interface BudgetSessionLike {
  readonly id: string
  readonly header: Pick<SessionHeader, 'origin' | 'parentSession'> & { readonly parentSessionId?: string }
}

/** 构造 {@link OutputBudgetPoolManager} 时的可选回调与上限配置。 */
export interface OutputBudgetPoolManagerOptions {
  readonly maxPools?: number
  readonly maxLineageEntries?: number
  readonly now?: () => number
  readonly lookupSession?: (sessionId: string) => BudgetSessionLike | undefined
  readonly isSessionLive?: (sessionId: string) => boolean
  readonly onError?: (message: string, error: unknown) => void
}

/** 输出 Token 预算池耗尽时在 `agent/pre-step` 抛出的规范错误。 */
export class OutputBudgetExceededError extends LlmError {
  /** 触发超限的根会话标识。 */
  readonly rootSessionId: string
  /** 当前被阻断的会话标识（根会话或其子会话）。 */
  readonly sessionId: string
  /** 预算池配置的输出 token 上限。 */
  readonly limitTokens: number
  /** 预算池当前累计已消耗的输出 token 数。 */
  readonly usedTokens: number

  constructor(params: {
    readonly rootSessionId: string
    readonly sessionId: string
    readonly limitTokens: number
    readonly usedTokens: number
  }) {
    const message = `输出 Token 预算已耗尽（已用 ${String(params.usedTokens)} / 上限 ${String(params.limitTokens)}，根会话 ${params.rootSessionId}）。请发送带新预算指令（如 +500k）的消息或清理预算池后继续。 / Output token budget exceeded (${String(params.usedTokens)}/${String(params.limitTokens)} tokens used for root session ${params.rootSessionId}). Send a new budget directive (e.g. +500k) or clear the pool to continue.`
    super(message, OUTPUT_BUDGET_EXCEEDED_CODE as BuiltinLlmFailureCode)
    this.name = 'OutputBudgetExceededError'
    this.rootSessionId = params.rootSessionId
    this.sessionId = params.sessionId
    this.limitTokens = params.limitTokens
    this.usedTokens = params.usedTokens
  }
}

interface SessionUsageSample {
  readonly turn: number
  readonly step: number
  readonly outputTokens: number
}

interface InternalBudgetPool {
  readonly rootSessionId: string
  limitTokens: number
  usedTokens: number
  directiveMessageId: string | undefined
  readonly attachedSessionIds: Set<string>
  readonly watermarks: Map<string, number>
  readonly samples: Map<string, SessionUsageSample>
  updatedAt: number
}

/**
 * 解析消息末尾显式标注的输出 Token 预算指令（必须携带 `[km]` 单位如 `+500k`、`+1m`、`+1.5m`、`+1k`，
 * 或显式 `budget:+<数字>[km]?` 前缀如 `budget:+1000`），拒绝普通裸整数（如 `offset +4096`、`diff\n+2048`）。
 * 使用十进制精确移位避免浮点误差；超出 `[1_000, 100_000_000]` 或非整数时返回 `undefined`。
 * @param text - 人类输入文本。
 * @returns 解析出的正整数输出 token 上限，无法解析或越界时返回 `undefined`。
 */
export function parseOutputBudgetDirective(text: string): number | undefined {
  if (typeof text !== 'string' || text.length === 0) return undefined
  const match = TRAILING_BUDGET_DIRECTIVE_RE.exec(text)
  if (match === null) return undefined
  const rawNumber = match[1] ?? match[3]
  const rawUnit = (match[2] ?? match[4] ?? '').toLowerCase()
  if (rawNumber === undefined) return undefined

  const scale = rawUnit === 'm' ? 6 : rawUnit === 'k' ? 3 : 0
  const dotIndex = rawNumber.indexOf('.')
  const integerPart = dotIndex === -1 ? rawNumber : rawNumber.slice(0, dotIndex)
  const fractionPart = dotIndex === -1 ? '' : rawNumber.slice(dotIndex + 1).replace(/0+$/u, '')
  if (fractionPart.length > scale) return undefined

  const scaledDigits = `${integerPart}${fractionPart}${'0'.repeat(scale - fractionPart.length)}`.replace(/^0+(?=\d)/u, '')
  if (scaledDigits.length === 0 || scaledDigits.length > 15) return undefined
  const tokens = Number(scaledDigits)
  if (!Number.isSafeInteger(tokens) || tokens < MIN_OUTPUT_BUDGET_TOKENS || tokens > MAX_OUTPUT_BUDGET_TOKENS) {
    return undefined
  }
  return tokens
}

function extractUserMessageText(message: UserMessage): string {
  const parts: string[] = []
  for (const block of message.content) {
    if (block.type === 'text') parts.push(block.text)
  }
  return parts.join('\n')
}

/**
 * 从一批用户消息中提取最后一条人类消息末尾携带的有效输出预算指令。
 * @param messages - 待扫描的用户消息列表。
 * @returns 命中的预算上限与对应消息标识；无有效指令时返回 `undefined`。
 */
export function extractOutputBudgetDirectiveFromMessages(
  messages: readonly UserMessage[],
): { readonly limitTokens: number; readonly messageId: string } | undefined {
  let matched: { readonly limitTokens: number; readonly messageId: string } | undefined
  for (const message of messages) {
    if (message.source.kind !== 'user') continue
    const limitTokens = parseOutputBudgetDirective(extractUserMessageText(message))
    if (limitTokens !== undefined) {
      matched = { limitTokens, messageId: String(message.id) }
    }
  }
  return matched
}

function readParentSessionId(header: BudgetSessionLike['header']): string | undefined {
  if (typeof header.parentSession === 'string' && header.parentSession.length > 0) {
    return header.parentSession
  }
  if (typeof header.parentSessionId === 'string' && header.parentSessionId.length > 0) {
    return header.parentSessionId
  }
  return undefined
}

function readValidCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function readRetryStartedCoords(
  event: { readonly type: string; readonly data: unknown },
): { readonly turn: number; readonly step: number } | undefined {
  if (event.type !== 'llm/retry-started' || !isRecord(event.data)) return undefined
  const turn = event.data['turn']
  const step = event.data['step']
  if (typeof turn !== 'number' || !Number.isSafeInteger(turn) || typeof step !== 'number' || !Number.isSafeInteger(step)) {
    return undefined
  }
  return { turn, step }
}

function readAssistantEventUsage(event: SessionEvent): TokenUsage | undefined {
  if (event.type === 'assistant/message') {
    if (event.data.usage !== undefined) return event.data.usage
    return Array.isArray(event.data.stream) ? lastAssistantStreamChunk(event.data.stream, 'usage')?.usage : undefined
  }
  if (event.type === 'assistant/attempt') {
    const rawData: unknown = event.data
    if (isRecord(rawData) && isRecord(rawData['usage'])) {
      const candidate = rawData['usage']
      const inputTokens = readValidCount(candidate['inputTokens']) ?? 0
      const outputTokens = readValidCount(candidate['outputTokens'])
      if (outputTokens !== undefined) return { inputTokens, outputTokens }
    }
    return Array.isArray(event.data.stream) ? lastAssistantStreamChunk(event.data.stream, 'usage')?.usage : undefined
  }
  return undefined
}

function hasModelSource(message: unknown): boolean {
  if (!isRecord(message)) return true
  const source = message['source']
  return !isRecord(source) || source['kind'] === 'model'
}

function isModelAssistantEvent(event: SessionEvent): boolean {
  if (event.type === 'assistant/attempt') return true
  if (event.type !== 'assistant/message') return false
  return hasModelSource(event.data.message)
}

function toPoolSnapshot(pool: InternalBudgetPool): OutputBudgetPoolSnapshot {
  const remainingTokens = Math.max(0, pool.limitTokens - pool.usedTokens)
  return Object.freeze({
    rootSessionId: pool.rootSessionId,
    limitTokens: pool.limitTokens,
    usedTokens: pool.usedTokens,
    remainingTokens,
    exhausted: pool.usedTokens >= pool.limitTokens,
    attachedSessionIds: Object.freeze([...pool.attachedSessionIds]),
    updatedAt: pool.updatedAt,
  })
}

function normalizePositiveLimit(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 1 ? value : fallback
}

/**
 * 跨子代理共享输出 Token 预算池管理器，同时实现 {@link OutputBudgetService}。
 */
export class OutputBudgetPoolManager implements OutputBudgetService {
  private readonly poolsByRoot = new Map<string, InternalBudgetPool>()
  private readonly sessionToRoot = new Map<string, string>()
  private readonly parentBySession = new Map<string, string>()
  private readonly listeners = new Set<OutputBudgetListener>()
  private readonly maxPools: number
  private readonly maxLineageEntries: number
  private readonly now: () => number
  private readonly lookupSession: ((sessionId: string) => BudgetSessionLike | undefined) | undefined
  private readonly isSessionLive: ((sessionId: string) => boolean) | undefined
  private readonly onError: ((message: string, error: unknown) => void) | undefined

  constructor(options: OutputBudgetPoolManagerOptions = {}) {
    this.maxPools = normalizePositiveLimit(options.maxPools, DEFAULT_MAX_POOLS)
    this.maxLineageEntries = normalizePositiveLimit(options.maxLineageEntries, DEFAULT_MAX_LINEAGE_ENTRIES)
    this.now = options.now ?? Date.now
    this.lookupSession = options.lookupSession
    this.isSessionLive = options.isSessionLive
    this.onError = options.onError
  }

  /**
   * 为根会话创建或重置输出预算池。
   * @param rootSessionId - 根会话标识。
   * @param limitTokens - 合法输出 token 上限（`1_000..100_000_000`）。
   * @param directiveMessageId - 可选消息标识，用于避免同消息在 `pre-step` 与 `user/message` 阶段重复重置。
   * @returns 创建或重置后的不可变预算池快照。
   */
  setPool(rootSessionId: string, limitTokens: number, directiveMessageId?: string): OutputBudgetPoolSnapshot {
    if (!Number.isSafeInteger(limitTokens) || limitTokens < MIN_OUTPUT_BUDGET_TOKENS || limitTokens > MAX_OUTPUT_BUDGET_TOKENS) {
      throw new RangeError(`output budget limitTokens must be an integer within ${String(MIN_OUTPUT_BUDGET_TOKENS)}..${String(MAX_OUTPUT_BUDGET_TOKENS)}`)
    }
    const existing = this.poolsByRoot.get(rootSessionId)
    if (existing !== undefined && directiveMessageId !== undefined && existing.directiveMessageId === directiveMessageId) {
      return toPoolSnapshot(existing)
    }

    const previousParentRoot = this.sessionToRoot.get(rootSessionId)
    if (previousParentRoot !== undefined && previousParentRoot !== rootSessionId) {
      const parentPool = this.poolsByRoot.get(previousParentRoot)
      if (parentPool !== undefined) {
        parentPool.attachedSessionIds.delete(rootSessionId)
        parentPool.samples.delete(rootSessionId)
      }
      this.sessionToRoot.delete(rootSessionId)
    }

    const now = this.now()
    let pool: InternalBudgetPool
    if (existing !== undefined) {
      existing.limitTokens = limitTokens
      existing.usedTokens = 0
      existing.directiveMessageId = directiveMessageId
      existing.samples.clear()
      existing.attachedSessionIds.add(rootSessionId)
      existing.updatedAt = now
      pool = existing
    } else {
      pool = {
        rootSessionId,
        limitTokens,
        usedTokens: 0,
        directiveMessageId,
        attachedSessionIds: new Set([rootSessionId]),
        watermarks: new Map(),
        samples: new Map(),
        updatedAt: now,
      }
    }

    this.evictOverflowPoolsBeforeInsert(rootSessionId)
    this.poolsByRoot.delete(rootSessionId)
    this.poolsByRoot.set(rootSessionId, pool)
    this.sessionToRoot.set(rootSessionId, rootSessionId)

    const snap = toPoolSnapshot(pool)
    this.emitChange({ rootSessionId, snapshot: snap })
    return snap
  }

  /**
   * 记录会话的父子谱系边，供后续多级递归追溯使用。
   * @param session - 包含父会话信息的会话视图。
   */
  recordLineage(session: BudgetSessionLike): void {
    const parentId = readParentSessionId(session.header)
    if (parentId !== undefined && parentId !== session.id) {
      lruSet(this.parentBySession, session.id, parentId, this.maxLineageEntries)
    }
  }

  /**
   * 尝试将指定会话（含任意深度子代理与 fork 子会话）递归挂载到其所属的祖先预算池。
   * @param session - 待挂载的会话视图。
   * @returns 挂载后的预算池只读快照；未命中祖先预算池时返回 `undefined`。
   */
  attachSession(session: BudgetSessionLike): OutputBudgetPoolSnapshot | undefined {
    this.recordLineage(session)
    const rootId = this.resolvePoolRootId(session.id)
    if (rootId === undefined) return undefined
    const pool = this.poolsByRoot.get(rootId)
    if (pool === undefined) return undefined
    const newlyAttached = !pool.attachedSessionIds.has(session.id)
    if (newlyAttached && pool.attachedSessionIds.size < MAX_ATTACHED_SESSIONS_PER_POOL) {
      pool.attachedSessionIds.add(session.id)
      this.sessionToRoot.set(session.id, rootId)
      pool.updatedAt = this.now()
      const snap = toPoolSnapshot(pool)
      this.emitChange({ rootSessionId: rootId, snapshot: snap })
      return snap
    }
    this.sessionToRoot.set(session.id, rootId)
    return toPoolSnapshot(pool)
  }

  /**
   * 消费 `session/event`：更新根会话预算指令、按单调 `seq` 幂等扣减输出 token，或在 `llm/retry-started` 时回滚暂扣样本。
   * @param session - 产生事件的会话视图。
   * @param event - 会话事件。
   * @returns 更新后的预算池只读快照；未关联池或非目标事件时返回 `undefined`。
   */
  observeSessionEvent(session: BudgetSessionLike, event: SessionEvent): OutputBudgetPoolSnapshot | undefined {
    this.recordLineage(session)
    if (event.type === 'user/message' && session.header.origin !== 'subagent') {
      const directive = extractOutputBudgetDirectiveFromMessages([event.data])
      if (directive !== undefined) {
        return this.setPool(session.id, directive.limitTokens, directive.messageId)
      }
    }

    const pool = this.resolveAndAttachPool(session)
    if (pool === undefined) return undefined

    const retryCoords = readRetryStartedCoords(event)
    if (retryCoords !== undefined) {
      const watermark = pool.watermarks.get(session.id)
      if (watermark !== undefined && event.seq <= watermark) return toPoolSnapshot(pool)
      pool.watermarks.set(session.id, event.seq)
      const previous = pool.samples.get(session.id)
      if (previous !== undefined && previous.turn === retryCoords.turn && previous.step === retryCoords.step) {
        pool.usedTokens = Math.max(0, pool.usedTokens - previous.outputTokens)
        pool.samples.delete(session.id)
        pool.updatedAt = this.now()
        const snap = toPoolSnapshot(pool)
        this.emitChange({ rootSessionId: pool.rootSessionId, snapshot: snap })
        return snap
      }
      return toPoolSnapshot(pool)
    }

    if ((event.type !== 'assistant/message' && event.type !== 'assistant/attempt') || !isModelAssistantEvent(event)) {
      return undefined
    }

    const watermark = pool.watermarks.get(session.id)
    if (watermark !== undefined && event.seq <= watermark) return toPoolSnapshot(pool)
    pool.watermarks.set(session.id, event.seq)

    const usage = readAssistantEventUsage(event)
    const outputTokens = readValidCount(usage?.outputTokens)
    if (outputTokens === undefined) return toPoolSnapshot(pool)

    const { turn, step } = event.data
    const previous = pool.samples.get(session.id)
    const replacedTokens = previous !== undefined && previous.turn === turn && previous.step === step
      ? previous.outputTokens
      : 0
    const nextUsed = pool.usedTokens - replacedTokens + outputTokens
    pool.usedTokens = Number.isSafeInteger(nextUsed) && nextUsed >= 0 ? nextUsed : Number.MAX_SAFE_INTEGER
    pool.samples.set(session.id, { turn, step, outputTokens })
    pool.updatedAt = this.now()

    const snap = toPoolSnapshot(pool)
    this.emitChange({ rootSessionId: pool.rootSessionId, snapshot: snap })
    return snap
  }

  /**
   * `agent/pre-step` 门控入口：根会话先识别新预算指令并创建/重置池；随后若所属池已耗尽则抛出 {@link OutputBudgetExceededError}。
   * @param agent - 即将执行下一步的 Agent 实例。
   * @param messages - 本轮输入的用户消息列表。
   */
  checkOrUpdateOnPreStep(agent: Pick<Agent, 'session'>, messages: readonly UserMessage[]): void {
    this.recordLineage(agent.session)
    if (agent.session.header.origin !== 'subagent') {
      const directive = extractOutputBudgetDirectiveFromMessages(messages)
      if (directive !== undefined) {
        this.setPool(agent.session.id, directive.limitTokens, directive.messageId)
      }
    }
    const pool = this.resolveAndAttachPool(agent.session)
    if (pool !== undefined && pool.usedTokens >= pool.limitTokens) {
      throw new OutputBudgetExceededError({
        rootSessionId: pool.rootSessionId,
        sessionId: agent.session.id,
        limitTokens: pool.limitTokens,
        usedTokens: pool.usedTokens,
      })
    }
  }

  /** 查询任意根会话或已挂载子会话所属预算池的只读快照。 */
  getSnapshot(sessionId: string): OutputBudgetPoolSnapshot | undefined {
    const rootId = this.resolvePoolRootId(sessionId)
    if (rootId === undefined) return undefined
    const pool = this.poolsByRoot.get(rootId)
    return pool === undefined ? undefined : toPoolSnapshot(pool)
  }

  /** 订阅预算池状态变更；返回幂等退订函数。 */
  subscribe(listener: OutputBudgetListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 主动清理指定根会话的预算池并兜底解绑所有指向该根会话的 `sessionToRoot` 条目，确保零泄漏。 */
  clearPool(rootSessionId: string): boolean {
    const pool = this.poolsByRoot.get(rootSessionId)
    if (pool === undefined) return false
    this.poolsByRoot.delete(rootSessionId)
    for (const attachedId of pool.attachedSessionIds) {
      if (this.sessionToRoot.get(attachedId) === rootSessionId) {
        this.sessionToRoot.delete(attachedId)
      }
    }
    for (const [mappedSessionId, mappedRoot] of [...this.sessionToRoot.entries()]) {
      if (mappedRoot === rootSessionId) {
        this.sessionToRoot.delete(mappedSessionId)
      }
    }
    this.sessionToRoot.delete(rootSessionId)
    this.emitChange({ rootSessionId, snapshot: undefined })
    return true
  }

  /**
   * 在会话销毁时立即回收死子会话的挂载与水位线条目（严格保留 `usedTokens` 不回滚）；
   * 若根会话先销毁但仍有存活子代理则保活预算池，待最后一个存活子代理销毁后自动清池。
   * @param sessionId - 已销毁的会话标识。
   */
  handleSessionDisposed(sessionId: string): void {
    const isDead = this.isSessionLive === undefined || !this.isSessionLive(sessionId)
    const rootPool = this.poolsByRoot.get(sessionId)
    if (rootPool !== undefined) {
      if (!isDead) return
      rootPool.samples.delete(sessionId)
      rootPool.watermarks.delete(sessionId)
      if (!this.hasAnyLiveSessionForRoot(sessionId, sessionId)) {
        this.clearPool(sessionId)
      }
      return
    }
    const ownerRoot = this.sessionToRoot.get(sessionId)
    if (ownerRoot === undefined) return
    const pool = this.poolsByRoot.get(ownerRoot)
    if (pool === undefined) {
      this.sessionToRoot.delete(sessionId)
      return
    }
    if (!isDead) return

    const removedFromAttached = pool.attachedSessionIds.delete(sessionId)
    pool.watermarks.delete(sessionId)
    pool.samples.delete(sessionId)
    if (this.sessionToRoot.get(sessionId) === ownerRoot) {
      this.sessionToRoot.delete(sessionId)
    }

    const rootStillLive = this.isSessionLive !== undefined && this.isSessionLive(ownerRoot)
    if (!rootStillLive && this.isSessionLive !== undefined && !this.hasAnyLiveSessionForRoot(ownerRoot, sessionId)) {
      this.clearPool(ownerRoot)
      return
    }

    if (removedFromAttached) {
      pool.updatedAt = this.now()
      this.emitChange({ rootSessionId: ownerRoot, snapshot: toPoolSnapshot(pool) })
    }
  }

  /**
   * 获取当前 `sessionToRoot` 映射表中的活跃条目数（供零泄漏单测校验）。
   * @returns 已映射的活跃会话数量。
   */
  trackedSessionMappingCount(): number {
    return this.sessionToRoot.size
  }

  /** 释放全部内存状态与订阅监听器。 */
  dispose(): void {
    this.poolsByRoot.clear()
    this.sessionToRoot.clear()
    this.parentBySession.clear()
    this.listeners.clear()
  }

  private hasAnyLiveSessionForRoot(rootSessionId: string, excludeSessionId: string): boolean {
    if (this.isSessionLive === undefined) return false
    const pool = this.poolsByRoot.get(rootSessionId)
    if (pool !== undefined) {
      for (const attachedId of pool.attachedSessionIds) {
        if (attachedId !== excludeSessionId && this.isSessionLive(attachedId)) return true
      }
    }
    for (const [mappedSessionId, mappedRoot] of this.sessionToRoot.entries()) {
      if (mappedRoot === rootSessionId && mappedSessionId !== excludeSessionId && this.isSessionLive(mappedSessionId)) {
        return true
      }
    }
    return false
  }

  private resolveAndAttachPool(session: BudgetSessionLike): InternalBudgetPool | undefined {
    const rootId = this.resolvePoolRootId(session.id)
    if (rootId === undefined) return undefined
    const pool = this.poolsByRoot.get(rootId)
    if (pool === undefined) return undefined
    if (!pool.attachedSessionIds.has(session.id) && pool.attachedSessionIds.size < MAX_ATTACHED_SESSIONS_PER_POOL) {
      pool.attachedSessionIds.add(session.id)
      this.sessionToRoot.set(session.id, rootId)
      pool.updatedAt = this.now()
      this.emitChange({ rootSessionId: rootId, snapshot: toPoolSnapshot(pool) })
    } else {
      this.sessionToRoot.set(session.id, rootId)
    }
    return pool
  }

  private resolvePoolRootId(sessionId: string): string | undefined {
    if (this.poolsByRoot.has(sessionId)) return sessionId
    const cachedRoot = this.sessionToRoot.get(sessionId)
    if (cachedRoot !== undefined) {
      if (this.poolsByRoot.has(cachedRoot)) return cachedRoot
      this.sessionToRoot.delete(sessionId)
    }

    const visited = new Set<string>([sessionId])
    let cursor: string | undefined = this.lookupParentSessionId(sessionId)
    for (let depth = 0; cursor !== undefined && depth < MAX_LINEAGE_DEPTH; depth += 1) {
      if (visited.has(cursor)) return undefined
      visited.add(cursor)
      if (this.poolsByRoot.has(cursor)) return cursor
      const ancestorRoot = this.sessionToRoot.get(cursor)
      if (ancestorRoot !== undefined && this.poolsByRoot.has(ancestorRoot)) return ancestorRoot
      cursor = this.lookupParentSessionId(cursor)
    }
    return undefined
  }

  private lookupParentSessionId(sessionId: string): string | undefined {
    const known = this.parentBySession.get(sessionId)
    if (known !== undefined) return known
    const session = this.lookupSession?.(sessionId)
    if (session === undefined) return undefined
    const parentId = readParentSessionId(session.header)
    if (parentId !== undefined && parentId !== sessionId) {
      lruSet(this.parentBySession, sessionId, parentId, this.maxLineageEntries)
    }
    return parentId
  }

  private evictOverflowPoolsBeforeInsert(incomingRootId: string): void {
    if (this.poolsByRoot.has(incomingRootId)) return
    while (this.poolsByRoot.size >= this.maxPools) {
      const oldest = this.poolsByRoot.keys().next()
      if (oldest.done) break
      this.clearPool(oldest.value)
    }
  }

  private emitChange(event: OutputBudgetChangeEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch (error: unknown) {
        this.onError?.('companion: output budget subscriber failed: %s', error)
      }
    }
  }
}
