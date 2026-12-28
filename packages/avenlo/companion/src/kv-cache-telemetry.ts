/**
 * 每会话真实 `cacheReadTokens` 加权 KV-Cache 命中率遥测。
 *
 * 严格区分 provider 未上报缓存字段（`hitRate: null` / `'unknown'`）与真实 0% 命中，
 * 绝不向系统提示词注入易变字段，仅在有界内存 `Map` 中按会话维护并随会话释放。
 */
import { lastAssistantStreamChunk, type TokenUsage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { isRecord, lruSet } from './shared.ts'

/** 内存 KV-Cache 遥测默认保留的活跃会话上限。 */
export const DEFAULT_MAX_KV_CACHE_TELEMETRY_SESSIONS = 256
const MAX_TRACKED_ROUTES_PER_SESSION = 16

/** KV-Cache 命中率观测状态：未上报、完整实测或部分步骤实测。 */
export type KvCacheHitRateStatus = 'unknown' | 'measured' | 'partial'

/** 单会话真实 token 加权 KV-Cache 命中率快照。 */
export interface SessionKvCacheStats {
  readonly sessionId: string
  readonly uncachedInputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly outputTokens: number
  readonly trackedSteps: number
  readonly unknownCacheSteps: number
  /** 按已上报缓存字段步骤的 prompt token 加权计算的命中率；未上报或分母为 0 时为 `null`。 */
  readonly hitRate: number | null
  readonly status: KvCacheHitRateStatus
  readonly updatedAt: number | null
}

/** {@link KvCacheTelemetry} 构造参数。 */
export interface KvCacheTelemetryOptions {
  readonly maxSessions?: number
  readonly now?: () => number
}

interface PendingPiAiZeroOmission {
  steps: number
  promptTokens: number
}

interface SessionKvCacheRecord {
  uncachedInputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  matchedPromptTokens: number
  matchedCacheReadTokens: number
  trackedSteps: number
  unknownCacheSteps: number
  lastSeq: number | undefined
  updatedAt: number
  readonly provenCacheRoutes: Set<string>
  readonly pendingZeroOmissionByRoute: Map<string, PendingPiAiZeroOmission>
}

/** 记入 `recordUsage` 的可选路由溯源信息。 */
export interface RecordUsageOptions {
  /** 来自 `llm-pi-ai` 适配器的稳定路由键（用于对账 `pi-ai` 省略的 0 命中步骤）。 */
  readonly piAiRouteKey?: string
}

function readValidTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

interface OptionalTokenCount {
  readonly present: boolean
  readonly valid: boolean
  readonly count: number | undefined
}

function readOptionalTokenCount(value: unknown): OptionalTokenCount {
  if (value === undefined) return { present: false, valid: true, count: undefined }
  const count = readValidTokenCount(value)
  return { present: true, valid: count !== undefined, count }
}

function extractUsageFromAssistantMessage(event: SessionEvent): TokenUsage | undefined {
  if (event.type !== 'assistant/message') return undefined
  if (event.data.usage !== undefined) return event.data.usage
  if (!Array.isArray(event.data.stream)) return undefined
  return lastAssistantStreamChunk(event.data.stream, 'usage')?.usage
}

function hasModelSource(message: unknown): boolean {
  if (!isRecord(message)) return true
  const source = message['source']
  return !isRecord(source) || source['kind'] === 'model'
}

function isModelAssistantMessage(event: SessionEvent): boolean {
  if (event.type !== 'assistant/message') return false
  return hasModelSource(event.data.message)
}

function extractPiAiRouteKey(message: unknown): string | undefined {
  if (!isRecord(message)) return undefined
  const source = message['source']
  if (!isRecord(source) || source['kind'] !== 'model') return undefined
  const provider = typeof source['provider'] === 'string' ? source['provider'].trim() : ''
  const model = typeof source['model'] === 'string' ? source['model'].trim() : ''
  if (provider.length === 0 || model.length === 0) return undefined
  const replayState = source['replayState']
  if (!isRecord(replayState)) return undefined
  const response = replayState['response']
  if (!isRecord(response) || response['kind'] !== 'pi-ai') return undefined
  const api = typeof response['api'] === 'string' ? response['api'].trim() : ''
  return `${provider}\0${model}\0${api}`
}

function addBoundedRoute(set: Set<string>, routeKey: string): void {
  if (set.has(routeKey)) {
    set.delete(routeKey)
  } else if (set.size >= MAX_TRACKED_ROUTES_PER_SESSION) {
    const oldest = set.values().next().value
    if (oldest !== undefined) set.delete(oldest)
  }
  set.add(routeKey)
}

function addPendingZeroOmission(
  map: Map<string, PendingPiAiZeroOmission>,
  routeKey: string,
  promptTokens: number,
): void {
  const existing = map.get(routeKey)
  if (existing !== undefined) {
    existing.steps += 1
    existing.promptTokens += promptTokens
    map.delete(routeKey)
    map.set(routeKey, existing)
    return
  }
  if (map.size >= MAX_TRACKED_ROUTES_PER_SESSION) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(routeKey, { steps: 1, promptTokens })
}

function normalizePositiveMaxSessions(value: number | undefined): number {
  if (value === undefined || !Number.isSafeInteger(value) || value < 1) {
    return DEFAULT_MAX_KV_CACHE_TELEMETRY_SESSIONS
  }
  return value
}

function buildEmptyStats(sessionId: string): SessionKvCacheStats {
  return Object.freeze({
    sessionId,
    uncachedInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    trackedSteps: 0,
    unknownCacheSteps: 0,
    hitRate: null,
    status: 'unknown' as const,
    updatedAt: null,
  })
}

function toStatsSnapshot(sessionId: string, record: SessionKvCacheRecord): SessionKvCacheStats {
  const hasMeasuredDenominator = record.trackedSteps > 0 && record.matchedPromptTokens > 0
  const hitRate = hasMeasuredDenominator
    ? record.matchedCacheReadTokens / record.matchedPromptTokens
    : null
  const status: KvCacheHitRateStatus = !hasMeasuredDenominator
    ? 'unknown'
    : record.unknownCacheSteps > 0
      ? 'partial'
      : 'measured'
  return Object.freeze({
    sessionId,
    uncachedInputTokens: record.uncachedInputTokens,
    cacheReadTokens: record.cacheReadTokens,
    cacheWriteTokens: record.cacheWriteTokens,
    outputTokens: record.outputTokens,
    trackedSteps: record.trackedSteps,
    unknownCacheSteps: record.unknownCacheSteps,
    hitRate,
    status,
    updatedAt: record.updatedAt,
  })
}

/**
 * 诚实统计每会话真实 KV-Cache 命中率的纯内存有界遥测表。
 */
export class KvCacheTelemetry {
  private readonly records = new Map<string, SessionKvCacheRecord>()
  private readonly maxSessions: number
  private readonly now: () => number

  constructor(options: KvCacheTelemetryOptions = {}) {
    this.maxSessions = normalizePositiveMaxSessions(options.maxSessions)
    this.now = options.now ?? Date.now
  }

  /**
   * 记入一次模型调用的真实 `TokenUsage`。
   * @param sessionId - 会话标识。
   * @param usage - provider 汇报的真实 token 统计；缺省或缺少缓存字段时记为 `unknown`。
   * @param seq - 可选会话事件单调序号；传入时重复序号将被幂等忽略。
   * @param options - 可选路由溯源选项（用于对账 `pi-ai` 省略的 0 命中步骤）。
   * @returns 更新后的只读会话缓存遥测快照。
   */
  recordUsage(
    sessionId: string,
    usage: TokenUsage | undefined,
    seq?: number,
    options?: RecordUsageOptions,
  ): SessionKvCacheStats {
    const now = this.now()
    let record = this.records.get(sessionId)
    if (record !== undefined && seq !== undefined && record.lastSeq !== undefined && seq <= record.lastSeq) {
      return toStatsSnapshot(sessionId, record)
    }
    if (record === undefined) {
      record = {
        uncachedInputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        matchedPromptTokens: 0,
        matchedCacheReadTokens: 0,
        trackedSteps: 0,
        unknownCacheSteps: 0,
        lastSeq: undefined,
        updatedAt: now,
        provenCacheRoutes: new Set(),
        pendingZeroOmissionByRoute: new Map(),
      }
    }
    if (seq !== undefined) record.lastSeq = seq
    record.updatedAt = now

    if (usage === undefined) {
      record.unknownCacheSteps += 1
      lruSet(this.records, sessionId, record, this.maxSessions)
      return toStatsSnapshot(sessionId, record)
    }

    const inputTokens = readValidTokenCount(usage.inputTokens)
    const outputTokens = readValidTokenCount(usage.outputTokens)
    const cacheRead = readOptionalTokenCount(usage.cacheReadTokens)
    const cacheWrite = readOptionalTokenCount(usage.cacheWriteTokens)
    const total = readOptionalTokenCount(usage.totalTokens)
    const piAiRouteKey = options?.piAiRouteKey

    if (inputTokens !== undefined) record.uncachedInputTokens += inputTokens
    if (outputTokens !== undefined) record.outputTokens += outputTokens

    const reportedAnyCache = cacheRead.present || cacheWrite.present
    const countsConsistent = (() => {
      if (!reportedAnyCache || inputTokens === undefined || !cacheRead.valid || !cacheWrite.valid || !total.valid) {
        return false
      }
      const readCount = cacheRead.count ?? 0
      const writeCount = cacheWrite.count ?? 0
      const promptSum = inputTokens + readCount + writeCount
      if (total.present && total.count !== undefined) {
        if (outputTokens === undefined) return false
        return promptSum + outputTokens === total.count
      }
      return true
    })()

    if (!countsConsistent || inputTokens === undefined) {
      const isCleanPiAiZeroOmission = piAiRouteKey !== undefined
        && !reportedAnyCache
        && inputTokens !== undefined
        && inputTokens > 0
        && outputTokens !== undefined
        && total.present
        && total.count === inputTokens + outputTokens
      if (isCleanPiAiZeroOmission) {
        if (record.provenCacheRoutes.has(piAiRouteKey)) {
          record.matchedPromptTokens += inputTokens
          record.trackedSteps += 1
        } else {
          record.unknownCacheSteps += 1
          addPendingZeroOmission(record.pendingZeroOmissionByRoute, piAiRouteKey, inputTokens)
        }
      } else {
        record.unknownCacheSteps += 1
      }
    } else {
      const readCount = cacheRead.count ?? 0
      const writeCount = cacheWrite.count ?? 0
      const promptTokens = inputTokens + readCount + writeCount
      record.cacheReadTokens += readCount
      record.cacheWriteTokens += writeCount
      if (promptTokens > 0) {
        if (piAiRouteKey !== undefined && (readCount > 0 || writeCount > 0)) {
          addBoundedRoute(record.provenCacheRoutes, piAiRouteKey)
          const pending = record.pendingZeroOmissionByRoute.get(piAiRouteKey)
          if (pending !== undefined) {
            record.pendingZeroOmissionByRoute.delete(piAiRouteKey)
            record.unknownCacheSteps = Math.max(0, record.unknownCacheSteps - pending.steps)
            record.trackedSteps += pending.steps
            record.matchedPromptTokens += pending.promptTokens
          }
        }
        record.matchedPromptTokens += promptTokens
        record.matchedCacheReadTokens += readCount
        record.trackedSteps += 1
      } else {
        record.unknownCacheSteps += 1
      }
    }

    lruSet(this.records, sessionId, record, this.maxSessions)
    return toStatsSnapshot(sessionId, record)
  }

  /**
   * 消费 `session/event` 中来自模型的 `assistant/message` 事件。
   * @param session - 产生事件的会话。
   * @param event - 会话事件。
   * @returns 更新后的快照；非目标事件返回 `undefined`。
   */
  observeSessionEvent(session: Pick<Session, 'id'>, event: SessionEvent): SessionKvCacheStats | undefined {
    if (event.type !== 'assistant/message' || !isModelAssistantMessage(event)) return undefined
    const usage = extractUsageFromAssistantMessage(event)
    const piAiRouteKey = extractPiAiRouteKey(event.data.message)
    return this.recordUsage(
      session.id,
      usage,
      event.seq,
      piAiRouteKey === undefined ? undefined : { piAiRouteKey },
    )
  }

  /**
   * 读取指定会话的 KV-Cache 遥测快照；未记录会话返回 `hitRate: null` 的 `unknown` 空快照。
   * @param sessionId - 会话标识。
   * @returns 指定会话的只读缓存遥测快照。
   */
  getSessionCacheStats(sessionId: string): SessionKvCacheStats {
    const record = this.records.get(sessionId)
    return record === undefined ? buildEmptyStats(sessionId) : toStatsSnapshot(sessionId, record)
  }

  /**
   * 判断指定会话当前是否在内存中保留统计条目。
   * @param sessionId - 会话标识。
   * @returns 存在该会话的遥测记录时返回 `true`。
   */
  hasSession(sessionId: string): boolean {
    return this.records.has(sessionId)
  }

  /**
   * 获取当前内存遥测表保留的会话数量。
   * @returns 已跟踪的活跃会话数。
   */
  trackedSessionCount(): number {
    return this.records.size
  }

  /**
   * 清理并释放单个会话的内存遥测条目。
   * @param sessionId - 会话标识。
   * @returns 原先存在对应条目并成功删除时返回 `true`。
   */
  reset(sessionId: string): boolean {
    return this.records.delete(sessionId)
  }

  /** 清空全部会话遥测条目。 */
  clear(): void {
    this.records.clear()
  }
}
