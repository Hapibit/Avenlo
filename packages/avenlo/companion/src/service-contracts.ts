/**
 * 搭子模块跨包可选服务的强类型结构守卫：
 * 彻底消除跨服务动态反射调用与跨包 Cordis TS2717 声明冲突。
 */
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ConfigureCall } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { isRecord } from './record-guard.ts'

/** 可选 Cordis 服务只读查询接口（与 `Context` 结构兼容，零类型强转）。 */
export interface OptionalServiceReader {
  get(name: string, strict?: boolean): unknown
}

/** 跨领域变更事件广播支持的领域名。 */
export type AvenloCoreDomain = 'memory' | 'companion' | 'pet' | 'commitments' | (string & {})

/** 跨领域变更通知事件载荷。 */
export interface AvenloCoreDomainEvent {
  readonly domain: AvenloCoreDomain
  readonly detail?: Record<string, unknown>
}

/** 跨领域变更监听回调类型。 */
export type AvenloCoreDomainListener = (event: AvenloCoreDomainEvent) => void

/** 仅包含只读查询能力的 `avenloCoreDb` 最小端口接口（供跨面摘要等只读消费方复用）。 */
export interface AvenloCoreDbReadOnlyPort {
  withRead<T>(fn: (db: DatabaseSync, prepare: (sql: string) => StatementSync) => T, fallback: T): T
}

/** 与 `memory/src/core-db.ts` 的 `AvenloCoreDbService` 方法签名精确对齐的端口接口。 */
export interface AvenloCoreDbPort extends AvenloCoreDbReadOnlyPort {
  readonly dbPath: string
  withImmediateTx<T>(fn: (db: DatabaseSync, prepare: (sql: string) => StatementSync) => T): T
  getSqliteDataVersion(): number
  notifyDomainChanged(domain: AvenloCoreDomain, detail?: Record<string, unknown>): void
  subscribeDomainChanged(listener: AvenloCoreDomainListener): () => void
  close(): void
}

/** `avenloMemoryContext` 可选只读隐私滤镜与记忆存活性查询契约。 */
export interface MemoryContextServicePort {
  getSessionLens?(sessionId: string): unknown
  classifyMemoryIds?(ids: readonly string[]): unknown
  hasLiveMemory?(id: string): unknown
}

/** `avenloMemoryDigest` 可选脱敏记忆摘要与变更订阅契约。 */
export interface MemoryDigestServicePort {
  getPetDigest(now: number, options?: { readonly maxItems?: number; readonly windowDays?: number }): unknown
  subscribe?(listener: () => void): unknown
}

/** `avenloMemoryConsolidate` 可选睡前记忆巩固契约。 */
export interface MemoryConsolidateServicePort {
  consolidateDream(sessionId: string, day: string, signal?: AbortSignal): unknown
  listPendingPetSessionIds?(): unknown
  hasUnconsolidatedCues?(sessionId: string): unknown
  needsHygieneConsolidation?(sessionId: string): unknown
}

/** `avenloDesktopPulse` 可选脱敏桌面脉冲订阅契约。 */
export interface DesktopPulseServicePort {
  current(): unknown
  subscribe?(listener: (snapshot: unknown) => void): unknown
}

/** `avenloVoicePresence` / `avenloVoice` 可选活跃通话状态探测契约。 */
export interface VoicePresenceProbePort {
  readonly active?: unknown
  readonly inCall?: unknown
  readonly calling?: unknown
  readonly activeCallCount?: unknown
  readonly activeSessionId?: unknown
  readonly activeCalls?: unknown
  readonly activeSessions?: unknown
  readonly calls?: unknown
  readonly hasActiveCall?: unknown
  readonly isActive?: unknown
  readonly isInCall?: unknown
  readonly isCallActive?: unknown
  readonly hasActiveCalls?: unknown
  readonly listActiveCalls?: unknown
  readonly status?: unknown
  readonly getState?: unknown
}

/** `avenloToolDeferral` 可选延迟加载工具注册契约。 */
export interface ToolDeferralServicePort {
  registerAgentTool(
    agent: Agent,
    definition: ToolDefinition,
    options: { readonly category: string; readonly keywords: readonly string[] },
  ): unknown
}

/** `avenloPetTodos` 共享个人待办存储契约。 */
export interface PetTodoServicePort {
  list(signal?: AbortSignal): Promise<unknown[]>
  create(input: { text: string; dueAt: number | null }, signal?: AbortSignal): Promise<unknown>
  update(
    id: string,
    patch: { text?: string; dueAt?: number | null; done?: boolean },
    expectedUpdatedAt: number,
    signal?: AbortSignal,
  ): Promise<unknown>
  remove(id: string, expectedUpdatedAt: number, signal?: AbortSignal): Promise<number>
}

/** `agentDefaultModel` 可选默认模型选择查询契约。 */
export interface DefaultModelSelectionPort {
  currentSelection(): { readonly provider?: string; readonly model?: string } | undefined
}

/** `llm` 流式请求输入契约。 */
export interface LlmStreamInputPort {
  system: string
  messages: readonly { role: 'user'; content: readonly { type: 'text'; text: string }[] }[]
  signal: AbortSignal
  [key: string]: unknown
}

/** `llm` 流式输出分片契约。 */
export type LlmStreamChunkPort =
  | { readonly type: 'text-delta'; readonly text: string }
  | { readonly type: 'block-end'; readonly block: { readonly type: string; readonly text?: string } }
  | {
    readonly type: 'finish'
    readonly reason: {
      readonly kind: string
      readonly failure?: { readonly code?: unknown; readonly message?: unknown }
    }
  }

/** `llm` 服务可用性探测与轻量调用契约。 */
export interface LlmServicePort {
  readonly available?: unknown
  hasAdapter?(provider: string): unknown
  providerRetryPolicy?(provider: string): unknown
  resolveModelInfo?(provider: string, model: string, signal?: AbortSignal): unknown
  prepareCall?(
    options: { provider: string; model: string; maxTokens?: number },
    signal: AbortSignal,
    configure?: ConfigureCall,
  ): Promise<{
    readonly config: Record<string, unknown>
    stream(input: LlmStreamInputPort): AsyncIterable<LlmStreamChunkPort>
    streamEphemeral?(input: LlmStreamInputPort): AsyncIterable<LlmStreamChunkPort>
  }>
}

/** 轻量日志记录器契约（用于无侵入诊断输出）。 */
export interface DebugLoggerPort {
  debug(message: string, ...args: unknown[]): void
}

/** 判断未知值是否满足 {@link AvenloCoreDbReadOnlyPort} 只读查询接口。 */
export function isAvenloCoreDbReadOnlyPort(value: unknown): value is AvenloCoreDbReadOnlyPort {
  return isRecord(value) && typeof value['withRead'] === 'function'
}

/** 判断未知值是否满足 {@link AvenloCoreDbPort} 全部必需方法与属性。 */
export function isAvenloCoreDbPort(value: unknown): value is AvenloCoreDbPort {
  return isRecord(value)
    && typeof value['dbPath'] === 'string'
    && typeof value['withImmediateTx'] === 'function'
    && typeof value['getSqliteDataVersion'] === 'function'
    && typeof value['notifyDomainChanged'] === 'function'
    && typeof value['subscribeDomainChanged'] === 'function'
    && typeof value['close'] === 'function'
    && isAvenloCoreDbReadOnlyPort(value)
}

/** 判断未知值是否满足 {@link PetTodoServicePort}。 */
export function isPetTodoServicePort(value: unknown): value is PetTodoServicePort {
  return isRecord(value)
    && typeof value['list'] === 'function'
    && typeof value['create'] === 'function'
    && typeof value['update'] === 'function'
    && typeof value['remove'] === 'function'
}

function isMemoryContextServicePort(value: unknown): value is MemoryContextServicePort { return isRecord(value) }
function isMemoryDigestServicePort(value: unknown): value is MemoryDigestServicePort {
  return isRecord(value) && typeof value['getPetDigest'] === 'function'
}
function isMemoryConsolidateServicePort(value: unknown): value is MemoryConsolidateServicePort {
  return isRecord(value) && typeof value['consolidateDream'] === 'function'
}
function isDesktopPulseServicePort(value: unknown): value is DesktopPulseServicePort {
  return isRecord(value) && typeof value['current'] === 'function'
}
function isVoicePresenceProbePort(value: unknown): value is VoicePresenceProbePort { return isRecord(value) }
function isToolDeferralServicePort(value: unknown): value is ToolDeferralServicePort {
  return isRecord(value) && typeof value['registerAgentTool'] === 'function'
}
function isDefaultModelSelectionPort(value: unknown): value is DefaultModelSelectionPort {
  return isRecord(value) && typeof value['currentSelection'] === 'function'
}
function isLlmServicePort(value: unknown): value is LlmServicePort { return isRecord(value) }
function isDebugLoggerPort(value: unknown): value is DebugLoggerPort {
  return isRecord(value) && typeof value['debug'] === 'function'
}

export function readCoreDbReadOnlyPort(ctx: OptionalServiceReader | undefined): AvenloCoreDbReadOnlyPort | undefined {
  const raw = ctx?.get('avenloCoreDb')
  return isAvenloCoreDbReadOnlyPort(raw) ? raw : undefined
}
export function readCoreDbPort(ctx: OptionalServiceReader | undefined): AvenloCoreDbPort | undefined {
  const raw = ctx?.get('avenloCoreDb')
  return isAvenloCoreDbPort(raw) ? raw : undefined
}
export function readPetTodoService(ctx: OptionalServiceReader | undefined): PetTodoServicePort | undefined {
  const raw = ctx?.get('avenloPetTodos')
  return isPetTodoServicePort(raw) ? raw : undefined
}
export function readMemoryContextService(ctx: OptionalServiceReader | undefined): MemoryContextServicePort | undefined {
  const raw = ctx?.get('avenloMemoryContext')
  return isMemoryContextServicePort(raw) ? raw : undefined
}
export function readMemoryDigestService(ctx: OptionalServiceReader | undefined): MemoryDigestServicePort | undefined {
  const raw = ctx?.get('avenloMemoryDigest')
  return isMemoryDigestServicePort(raw) ? raw : undefined
}
export function readMemoryConsolidateService(ctx: OptionalServiceReader | undefined): MemoryConsolidateServicePort | undefined {
  const raw = ctx?.get('avenloMemoryConsolidate')
  return isMemoryConsolidateServicePort(raw) ? raw : undefined
}
export function readDesktopPulseService(ctx: OptionalServiceReader | undefined): DesktopPulseServicePort | undefined {
  const raw = ctx?.get('avenloDesktopPulse')
  return isDesktopPulseServicePort(raw) ? raw : undefined
}
export function readVoiceProbeService(
  ctx: OptionalServiceReader | undefined,
  serviceName: 'avenloVoicePresence' | 'avenloVoice',
): VoicePresenceProbePort | undefined {
  const raw = ctx?.get(serviceName)
  return isVoicePresenceProbePort(raw) ? raw : undefined
}
export function readToolDeferralService(ctx: OptionalServiceReader | undefined): ToolDeferralServicePort | undefined {
  const raw = ctx?.get('avenloToolDeferral')
  return isToolDeferralServicePort(raw) ? raw : undefined
}
export function readDefaultModelSelectionService(ctx: OptionalServiceReader | undefined): DefaultModelSelectionPort | undefined {
  const raw = ctx?.get('agentDefaultModel')
  return isDefaultModelSelectionPort(raw) ? raw : undefined
}
export function readLlmService(ctx: OptionalServiceReader | undefined): LlmServicePort | undefined {
  const raw = ctx?.get('llm')
  return isLlmServicePort(raw) ? raw : undefined
}
export function readDebugLogger(ctx: OptionalServiceReader | undefined): DebugLoggerPort | undefined {
  if (!isRecord(ctx)) return undefined
  const logger = ctx['logger']
  return isDebugLoggerPort(logger) ? logger : undefined
}

/** 提取已解析模型信息中的推理能力与可选推理档位列表，供 `AttentionArbiter` 门控核验。 */
export function extractReasoningModelCapabilities(info: unknown): {
  readonly hasReasoningCapability: boolean
  readonly reasoningEfforts: readonly string[]
} {
  if (!isRecord(info)) return { hasReasoningCapability: false, reasoningEfforts: [] }
  const reasoning = info['reasoning']
  if (!isRecord(reasoning)) return { hasReasoningCapability: false, reasoningEfforts: [] }
  const rawEfforts = reasoning['efforts']
  const efforts: string[] = []
  if (Array.isArray(rawEfforts)) {
    for (const item of rawEfforts) {
      if (isRecord(item) && typeof item['id'] === 'string' && item['id'].trim().length > 0) efforts.push(item['id'].trim())
      else if (typeof item === 'string' && item.trim().length > 0) efforts.push(item.trim())
    }
  }
  return { hasReasoningCapability: true, reasoningEfforts: efforts }
}
