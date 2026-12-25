/**
 * 桌宠模块跨包可选服务的强类型结构守卫：
 * 彻底消除跨服务动态反射调用（`.call` / `.apply`）与跨包 Cordis TS2717 声明冲突。
 */
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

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

/** 与 `memory/src/core-db.ts` 的 `AvenloCoreDbService` 方法签名精确对齐的端口接口。 */
export interface AvenloCoreDbPort {
  readonly dbPath: string
  withRead<T>(fn: (db: DatabaseSync, prepare: (sql: string) => StatementSync) => T, fallback: T): T
  withImmediateTx<T>(fn: (db: DatabaseSync, prepare: (sql: string) => StatementSync) => T): T
  getSqliteDataVersion(): number
  notifyDomainChanged(domain: AvenloCoreDomain, detail?: Record<string, unknown>): void
  subscribeDomainChanged(listener: AvenloCoreDomainListener): () => void
  close(): void
}

/** 五态专注等级枚举（与 `companion/src/attention-arbiter-types.ts` 精确对齐）。 */
export type AttentionFocusLevel =
  | 'L0_CODING_FLOW'
  | 'L1_ACTIVE_CHAT'
  | 'L2_IDLE_TRANSITION'
  | 'L3_DEEP_IDLE'
  | 'DND_OR_CALL'

/** 事件驱动推送至仲裁器的实时专注信号。 */
export interface FocusSignalInput {
  readonly explicitLevel?: AttentionFocusLevel | null
  readonly desktopCategory?: string | null
  readonly desktopPaused?: boolean
  readonly pauseReason?: string | null
  readonly continuousMinutes?: number
  readonly idleMs?: number
  readonly activeChatTurn?: boolean
  readonly lastChatActivityAt?: number
  readonly inCall?: boolean
  readonly dnd?: boolean
  readonly nowMs?: number
}

/** 跨端主动触达投递目标表面（与 `companion/src/attention-arbiter-types.ts` 对齐）。 */
export type ProactiveDeliverySurface = 'desktop_pet' | 'qq_owner_dm' | 'suppressed'

/** 跨端主动触达投递请求载荷（与 `companion/src/attention-arbiter-types.ts` 对齐）。 */
export interface ProactiveDeliveryRequest {
  readonly eventKey: string
  readonly category: string
  readonly text: string
  readonly nowMs?: number
  readonly afkMinutes?: number
  readonly hasActiveVoiceCall?: boolean
}

/** 跨端主动触达投递路由回执（与 `companion/src/attention-arbiter-types.ts` 对齐）。 */
export interface ProactiveDeliveryRouteResult {
  readonly delivered: boolean
  readonly surface: ProactiveDeliverySurface
  readonly eventKey: string
  readonly reason?: string
}

/** 后台静默 LLM 调用许可申请参数。 */
export interface BackgroundLlmPermitRequest {
  readonly kind: string
  readonly allowReasoningModels?: boolean
  readonly modelId?: string
  readonly hasReasoningCapability?: boolean
  readonly reasoningEfforts?: readonly string[]
  readonly lens?: string
  readonly estimatedTokens?: number
  readonly nowMs?: number
  readonly ignoreFocusLevel?: boolean
}

/** 后台静默 LLM 许可裁决结果。 */
export interface BackgroundLlmPermitDecision {
  readonly allowed: boolean
  readonly reason?: string
  readonly focusLevel: AttentionFocusLevel
  readonly remainingCalls: number
  readonly remainingTokens: number
  readonly reservationId?: string
}

/** 当日后台 LLM 预算只读快照。 */
export interface BackgroundLlmBudgetSnapshot {
  readonly day: string
  readonly usedCalls: number
  readonly maxCalls: number
  readonly usedTokens: number
  readonly maxTokens: number
}

/** 环境打扰门控结构化判定结果。 */
export interface AmbientGateEvaluation {
  readonly allowed: boolean
  readonly reason?: string
  readonly focusLevel: AttentionFocusLevel
}

/** 宿主 `avenloAttentionArbiter`（或测试用 `avenloAttentionGate`）服务结构端口。 */
export interface AttentionArbiterServicePort {
  canEmitAmbient(category: string, nowMs?: number, options?: Record<string, unknown>): unknown
  recordAmbientEmitted(category: string, nowMs?: number): unknown
  enqueueAmbient?(candidate: unknown): unknown
  drainAmbient?(nowMs?: number): unknown
  replanAmbient?(liveContext?: unknown, filter?: (candidate: never) => boolean): unknown
  recordAmbientFeedback?(category: string, outcome: string, nowMs?: number): unknown
  supersedeAmbientIgnored?(category: string, outcome: string, nowMs?: number): unknown
  hydrateAmbientCalibration?(entries: readonly unknown[]): unknown
  getAmbientCalibration?(category: string): unknown
  getFocusLevel?(nowMs?: number): unknown
  afkDurationMs?(nowMs?: number): unknown
  hasRemoteDeliveryChannel?(): unknown
  updateFocusSignal?(signal: FocusSignalInput): unknown
  dispatchProactiveDelivery?(
    request: ProactiveDeliveryRequest,
    desktopDeliver?: (request: ProactiveDeliveryRequest) => boolean | Promise<boolean>,
  ): unknown
  evaluateAmbientGate?(category: string, nowMs?: number, options?: Record<string, unknown>): unknown
  acquireBackgroundLlmPermit?(request: BackgroundLlmPermitRequest): unknown
  recordBackgroundLlmUsage?(tokens: number, nowMs?: number, reservationId?: string): unknown
  releaseBackgroundLlmPermit?(reservationId: string, nowMs?: number): unknown
  getBackgroundLlmBudget?(nowMs?: number): unknown
  registerWakeupTask?(
    id: string,
    computeNextDueAt: (nowMs: number) => number | null,
    onDue: (nowMs: number) => void | Promise<void>,
  ): () => void
  rescheduleWakeups?(nowMs?: number): unknown
}

/** `avenloMemoryContext` 可选隐私滤镜与遗忘墓碑查询契约。 */
export interface MemoryContextServicePort {
  getSessionLens?(sessionId: string): unknown
  isTombstoned?(text: string, scope?: unknown, options?: { readonly sessionId?: string }): unknown
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * 记忆库更正、遗忘或撤销通知，用于清理桌宠自由聊缓存中的已遗忘条目。
     * @mode emit
     * @param detail - 变更类型摘要。
     */
    'avenlo/memory-changed'(detail: { readonly kind: string; readonly affectedIds?: readonly string[] }): void
  }
}

/** `avenloMemoryDigest` 可选脱敏记忆摘要与变更订阅契约。 */
export interface MemoryDigestServicePort {
  getPetDigest(now: number, options?: { readonly maxItems?: number; readonly windowDays?: number }): unknown
  subscribe?(listener: () => void): (() => void) | void
}

/** `avenloMemory` / `avenloMemoryConsolidate` 可选临时互动线索记录契约。 */
export interface MemoryCueRecorderPort {
  recordEphemeralCue?(payload: unknown): unknown
  recordCue?(payload: unknown): unknown
  addCue?(payload: unknown): unknown
  noteCue?(payload: unknown): unknown
}

/** `avenloCompanion` 可选搭子状态读取与互动契约。 */
export interface CompanionServicePort {
  silent?(): unknown
  proactivity?(): unknown
  snapshot?(): unknown
  snapshotFor?(sessionId: string): unknown
  getSnapshot?(): unknown
  ambientNow?(sessionId?: string): unknown
  anger?(): unknown
  moodLabel?(): unknown
  teachingStyle?(): unknown
  relationshipSummary?(nowMs?: number): unknown
  recentPetMoment?(nowMs?: number): unknown
  learningSignalFor?(sessionId: string, nowMs?: number): unknown
  learningHighlights?(): unknown
  recentLearningHighlights?: unknown
  lifeHeroSnapshot?(sessionId?: string, nowMs?: number): unknown
  learningTrailFor?(sessionId: string, nowMs?: number): unknown
  lifeOverview?(day?: string): unknown
  setVibePreset?(preset: string, signal?: AbortSignal, options?: { readonly preserveSilent?: boolean }): unknown
  recordOwnerChatPromise?(
    input: {
      readonly sessionId: string
      readonly text: string
      readonly messageId?: string
      readonly at?: number
      readonly source?: string
    },
    signal?: AbortSignal,
  ): unknown
}

/** `avenloCompanionUi` 可选氛围档位同步契约。 */
export interface CompanionUiServicePort {
  setVibePreset?(preset: string, signal?: AbortSignal): unknown
}

/** `avenloDesktopPulse` 可选脱敏桌面脉冲订阅与开关契约。 */
export interface DesktopPulseServicePort {
  current?(): unknown
  isEnabled?(): boolean
  setEnabled?(enabled: boolean): unknown
  subscribe?(listener: (snapshot: unknown) => void): (() => void) | void
}

/** `avenloVoicePresence` 可选活跃语音通话状态探测契约。 */
export interface VoicePresenceServicePort {
  hasActiveCall(sessionId?: string): unknown
}

/** `avenloToolDeferral` 可选延迟加载工具注册契约。 */
export interface ToolDeferralServicePort {
  registerAgentTool(
    agent: Agent,
    definition: ToolDefinition,
    options: { readonly category: string; readonly keywords: readonly string[] },
  ): unknown
}

/** `avenloKnowledgeUi` 可选本地文件入库契约。 */
export interface KnowledgeUiServicePort {
  importLocalFileForSession(
    sessionId: string,
    canonicalPath: string,
    fileName: string,
    signal: AbortSignal,
  ): unknown
}

/** `agentDefaultModel` 可选默认模型选择查询契约。 */
export interface DefaultModelSelectionPort {
  currentSelection(): { readonly provider?: string; readonly model?: string } | undefined
}

/** `llm` 可选模型能力解析契约。 */
export interface LlmModelInfoResolverPort {
  resolveModelInfo?(provider: string, model: string, signal?: AbortSignal): unknown
}

/** 轻量日志记录器契约。 */
export interface DebugLoggerPort {
  debug(message: string, ...args: unknown[]): void
}

const REASONING_MODEL_ID_RE = /(?:reasoner|thinking|(?:^|[-:_/.])o[134](?=[-:_/.]|$)|(?:^|[-:_/.])r1(?=[-:_/.]|$)|\bqwq\b)/iu

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 判断未知值是否满足 {@link AvenloCoreDbPort} 全部必需方法与属性。 */
export function isAvenloCoreDbPort(value: unknown): value is AvenloCoreDbPort {
  return isObjectRecord(value)
    && typeof value['dbPath'] === 'string'
    && typeof value['withRead'] === 'function'
    && typeof value['withImmediateTx'] === 'function'
    && typeof value['getSqliteDataVersion'] === 'function'
    && typeof value['notifyDomainChanged'] === 'function'
    && typeof value['subscribeDomainChanged'] === 'function'
    && typeof value['close'] === 'function'
}

/** 判断未知值是否满足 {@link AttentionArbiterServicePort} 必需门控方法。 */
export function isAttentionArbiterServicePort(value: unknown): value is AttentionArbiterServicePort {
  return isObjectRecord(value)
    && typeof value['canEmitAmbient'] === 'function'
    && typeof value['recordAmbientEmitted'] === 'function'
}

export function readCoreDbPort(ctx: OptionalServiceReader | undefined): AvenloCoreDbPort | undefined {
  const raw = ctx?.get('avenloCoreDb')
  return isAvenloCoreDbPort(raw) ? raw : undefined
}

/** 优先读取宿主 `avenloAttentionArbiter`，仅在精简单测缺失仲裁器时回落至 `avenloAttentionGate`。 */
export function readAttentionArbiterPort(ctx: OptionalServiceReader | undefined): AttentionArbiterServicePort | undefined {
  const arbiter = ctx?.get('avenloAttentionArbiter')
  if (isAttentionArbiterServicePort(arbiter)) return arbiter
  const gate = ctx?.get('avenloAttentionGate')
  return isAttentionArbiterServicePort(gate) ? gate : undefined
}

function isMemoryContextServicePort(value: unknown): value is MemoryContextServicePort { return isObjectRecord(value) }
function isMemoryDigestServicePort(value: unknown): value is MemoryDigestServicePort {
  return isObjectRecord(value) && typeof value['getPetDigest'] === 'function'
}
function isMemoryCueRecorderPort(value: unknown): value is MemoryCueRecorderPort { return isObjectRecord(value) }
function isCompanionServicePort(value: unknown): value is CompanionServicePort { return isObjectRecord(value) }
function isCompanionUiServicePort(value: unknown): value is CompanionUiServicePort { return isObjectRecord(value) }
function isDesktopPulseServicePort(value: unknown): value is DesktopPulseServicePort { return isObjectRecord(value) }
function isVoicePresenceServicePort(value: unknown): value is VoicePresenceServicePort {
  return isObjectRecord(value) && typeof value['hasActiveCall'] === 'function'
}
function isToolDeferralServicePort(value: unknown): value is ToolDeferralServicePort {
  return isObjectRecord(value) && typeof value['registerAgentTool'] === 'function'
}
function isKnowledgeUiServicePort(value: unknown): value is KnowledgeUiServicePort {
  return isObjectRecord(value) && typeof value['importLocalFileForSession'] === 'function'
}
function isDefaultModelSelectionPort(value: unknown): value is DefaultModelSelectionPort {
  return isObjectRecord(value) && typeof value['currentSelection'] === 'function'
}
function isLlmModelInfoResolverPort(value: unknown): value is LlmModelInfoResolverPort { return isObjectRecord(value) }
function isDebugLoggerPort(value: unknown): value is DebugLoggerPort {
  return isObjectRecord(value) && typeof value['debug'] === 'function'
}

export function readMemoryContextService(ctx: OptionalServiceReader | undefined): MemoryContextServicePort | undefined {
  const raw = ctx?.get('avenloMemoryContext')
  return isMemoryContextServicePort(raw) ? raw : undefined
}

export function readMemoryDigestService(ctx: OptionalServiceReader | undefined): MemoryDigestServicePort | undefined {
  const raw = ctx?.get('avenloMemoryDigest')
  return isMemoryDigestServicePort(raw) ? raw : undefined
}

export function readMemoryCueRecorder(
  ctx: OptionalServiceReader | undefined,
  serviceName: 'avenloMemory' | 'avenloMemoryConsolidate',
): MemoryCueRecorderPort | undefined {
  const raw = ctx?.get(serviceName)
  return isMemoryCueRecorderPort(raw) ? raw : undefined
}

export function readCompanionService(ctx: OptionalServiceReader | undefined): CompanionServicePort | undefined {
  const raw = ctx?.get('avenloCompanion')
  return isCompanionServicePort(raw) ? raw : undefined
}

export function readCompanionUiService(ctx: OptionalServiceReader | undefined): CompanionUiServicePort | undefined {
  const raw = ctx?.get('avenloCompanionUi')
  return isCompanionUiServicePort(raw) ? raw : undefined
}

export function readDesktopPulseService(ctx: OptionalServiceReader | undefined): DesktopPulseServicePort | undefined {
  const raw = ctx?.get('avenloDesktopPulse')
  return isDesktopPulseServicePort(raw) ? raw : undefined
}

export function readVoicePresenceService(ctx: OptionalServiceReader | undefined): VoicePresenceServicePort | undefined {
  const raw = ctx?.get('avenloVoicePresence')
  return isVoicePresenceServicePort(raw) ? raw : undefined
}

export function readToolDeferralService(ctx: OptionalServiceReader | undefined): ToolDeferralServicePort | undefined {
  const raw = ctx?.get('avenloToolDeferral')
  return isToolDeferralServicePort(raw) ? raw : undefined
}

export function readKnowledgeUiService(ctx: OptionalServiceReader | undefined): KnowledgeUiServicePort | undefined {
  const raw = ctx?.get('avenloKnowledgeUi')
  return isKnowledgeUiServicePort(raw) ? raw : undefined
}

export function readDefaultModelSelectionService(ctx: OptionalServiceReader | undefined): DefaultModelSelectionPort | undefined {
  const raw = ctx?.get('agentDefaultModel')
  return isDefaultModelSelectionPort(raw) ? raw : undefined
}

export function readLlmModelInfoResolver(ctx: OptionalServiceReader | undefined): LlmModelInfoResolverPort | undefined {
  const raw = ctx?.get('llm')
  return isLlmModelInfoResolverPort(raw) ? raw : undefined
}

export function readDebugLogger(ctx: OptionalServiceReader | undefined): DebugLoggerPort | undefined {
  if (!isObjectRecord(ctx)) return undefined
  const logger = ctx['logger']
  return isDebugLoggerPort(logger) ? logger : undefined
}

/** 提取已解析模型信息中的推理能力与可选推理档位列表，供后台静默 LLM 硬锁核验。 */
export function extractReasoningModelCapabilities(info: unknown): {
  readonly hasReasoningCapability: boolean
  readonly reasoningEfforts: readonly string[]
} {
  if (!isObjectRecord(info)) return { hasReasoningCapability: false, reasoningEfforts: [] }
  const reasoning = info['reasoning']
  if (!isObjectRecord(reasoning)) return { hasReasoningCapability: false, reasoningEfforts: [] }
  const rawEfforts = reasoning['efforts']
  const efforts: string[] = []
  if (Array.isArray(rawEfforts)) {
    for (const item of rawEfforts) {
      if (isObjectRecord(item) && typeof item['id'] === 'string' && item['id'].trim().length > 0) efforts.push(item['id'].trim())
      else if (typeof item === 'string' && item.trim().length > 0) efforts.push(item.trim())
    }
  }
  return { hasReasoningCapability: true, reasoningEfforts: efforts }
}

/** 独立判定目标模型是否属于无法关闭思考的强制推理模型（与 `AttentionArbiter` 硬锁口径逐项对齐）。 */
export function isMandatoryReasoningModel(input: {
  readonly modelId?: string | undefined
  readonly hasReasoningCapability?: boolean
  readonly reasoningEfforts?: readonly string[]
}): boolean {
  const canTurnOff = input.reasoningEfforts?.some(effort => effort === 'off' || effort === 'none') === true
  if (input.hasReasoningCapability === true && !canTurnOff) return true
  const modelId = input.modelId?.trim() ?? ''
  return modelId.length > 0 && REASONING_MODEL_ID_RE.test(modelId)
}
