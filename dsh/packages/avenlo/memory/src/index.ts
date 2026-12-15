/** Avenlo 进程级记忆拥有者；近期只走唯一的官方 required context。 */
import type { Context, Fiber } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-compaction'
import type {} from '@deepseek-ai/dsh-user-questions'
import type {} from '@deepseek-ai/dsh-session-query'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { MemoryStore } from './store.ts'
import { MemoryHost } from './approval.ts'
import {
  createMemoryEmbeddingResolver,
  readMemoryBailianKey,
  readRemoteEmbeddingKey,
  validateMemoryEmbeddingOptions,
} from './embedding.ts'
import { registerExperienceTools } from './experience-tools.ts'
import { registerMemoryTools } from './tools.ts'
import { isPetEphemeralSession } from './cues.ts'
import { CausalOutcomeTracker, computeAdoptedMemoryIds, inferRecallQueryDomain } from './retrieval-harness.ts'
import { isStudyMemoryText, isUserCorrectionOrDissatisfaction } from './confirmation-policy.ts'
import { needsSensitiveConfirmation } from './evolution.ts'
import { experienceCandidates } from './experience.ts'
import { isOwnerSource } from './sources.ts'
import { resolveWorkspaceAnchors } from './memory-cards.ts'
import { consolidateCues, MemoryUiRemote } from './remote.ts'
import { enrichMemoryCardsWithModel, type ModelIndexRetryState } from './llm-index.ts'
import { memoryView } from './workspace.ts'
import { createScopedMemoryRead } from './scoped-read.ts'
import type { ScopedMemoryRead } from './scoped-read.ts'
import {
  computePedagogySuppressionKey,
  parsePedagogyTransferCheckPayload,
  type PedagogyTransferCheckInput,
} from './pedagogy-bridge.ts'
import {
  CODE_EXEC_EXFIL_TOOL_RE,
  EXTERNAL_TAINT_TOOL_RE,
  SHELL_EXEC_TOOL_RE,
  isCleanSameRootAgentMessage,
  isLiveNonSubagentRoot,
  registerSubagentMemoryProposeTool,
  renderSubagentWorkspaceSnapshot,
  resolveRootSessionId,
} from './subagent-bridge.ts'
import {
  MEMORY_BAILIAN_MODELS,
  MEMORY_BAILIAN_REGIONS,
  MEMORY_EMBEDDING_MODES,
  MEMORY_RECALL_STRATEGIES,
  type MemoryBailianEmbeddingSettings,
  type MemoryConsolidateService,
  type MemoryDigestService,
  type MemoryEmbeddingMode,
  type MemoryId,
  type MemoryLimits,
  type MemoryLocalEmbeddingSettings,
  type MemoryPetDigestItem,
  type MemoryPetDigestOptions,
  type MemoryRecallStrategy,
  type MemoryRemoteEmbeddingSettings,
  type SessionMemoryLens,
} from './types.ts'

interface OptionalPlanModeService {
  isRestricted?(agent: Agent): boolean
}

interface OptionalAgentPresetsLookup {
  serviceFor?(agent: Agent, name: 'planMode'): OptionalPlanModeService | undefined
}

function isAgentInReadOnlyPlanMode(ctx: Context, agent: Agent): boolean {
  const presets = (
    (agent.ctx as { get(name: string): unknown }).get('agentPresets')
    ?? (ctx as { get(name: string): unknown }).get('agentPresets')
  ) as OptionalAgentPresetsLookup | undefined
  const fromPreset = typeof presets?.serviceFor === 'function' ? presets.serviceFor(agent, 'planMode') : undefined
  const fromAgent = (agent.ctx as { get(name: string): unknown }).get('planMode') as OptionalPlanModeService | undefined
  const fromCtx = (ctx as { get(name: string): unknown }).get('planMode') as OptionalPlanModeService | undefined
  const plan = fromPreset ?? fromAgent ?? fromCtx
  return typeof plan?.isRestricted === 'function' ? plan.isRestricted(agent) : false
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Per-turn local BM25 `<recalled_memory>` context injected by `avenlo-memory` without mutating `runtime-context`. */
    'avenlo-memory': { kind: 'avenlo-memory' } & ContextFormed
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    avenloMemoryRead: ScopedMemoryRead
    avenloMemoryContext: { renderForSession(sessionId: string): string }
    avenloMemoryDigest: MemoryDigestService
    avenloMemoryConsolidate: MemoryConsolidateService
  }
  interface Events {
    /**
     * Notify live consumers (such as active voice sessions and companion PersonaTree)
     * when committed memories are forgotten, corrected, undone, or reverted.
     * @param detail - Discriminated kind and optional affected memory IDs of the committed memory invalidation or replacement.
     * @mode emit
     */
    'avenlo/memory-changed'(detail: {
      readonly kind: 'forget' | 'correct' | 'undo' | 'revert'
      readonly affectedIds?: readonly MemoryId[]
    }): void
    /**
     * Notify live consumers when committed memories or ordering preferences are newly added or approved.
     * @param detail - Discriminated kind of the committed memory addition, draft approval, or preference update.
     * @mode emit
     */
    'avenlo/memory-updated'(detail: { readonly kind: 'remember' | 'approve' | 'preference' }): void
    /**
     * Volatile config values committed into the running fiber without remounting.
     * @param paths - Updated volatile config paths.
     * @mode emit
     */
    'loader/volatile-update'(paths: readonly (readonly string[])[]): void
    /**
     * Read-only pedagogy transfer-check signal emitted by `avenlo-practice` when `'protected-core'`
     * verification settles; consumed fail-closed to stage reviewable study drafts without mutating
     * active memories directly.
     * @param payload - Read-only transfer-check settlement event.
     * @mode emit
     */
    'avenlo/pedagogy-transfer-check'(payload: PedagogyTransferCheckInput): void
  }
}

export type {
  MemoryAttentionItem,
  MemoryBailianEmbeddingSettings,
  MemoryBailianModel,
  MemoryBailianRegion,
  MemoryCategory,
  MemoryCodeDriftedItem,
  MemoryConsolidateResult,
  MemoryConsolidateService,
  MemoryConsolidateTrigger,
  MemoryContradictionPair,
  MemoryCue,
  MemoryCueKind,
  MemoryCueStatus,
  MemoryDigestService,
  MemoryDreamHygieneResult,
  MemoryDuplicateCluster,
  MemoryEmbeddingConfig,
  MemoryEmbeddingMode,
  MemoryFlakyProcedureItem,
  MemoryHealthGrade,
  MemoryHealthReport,
  MemoryId,
  MemoryLimits,
  MemoryLocalEmbeddingSettings,
  MemoryPetDigestItem,
  MemoryPetDigestOptions,
  MemoryRecallOutcome,
  MemoryRecallStrategy,
  MemoryRemoteEmbeddingSettings,
  MemoryRevertResult,
  MemoryRotCandidate,
  MemorySource,
  MemoryTopicBucketSummary,
  ProceduralSkillSpec,
  RecentNoteInput,
  RecentWriter,
  SessionMemoryLens,
  SessionMemoryPolicy,
} from './types.ts'
export {
  MEMORY_BAILIAN_MODELS,
  MEMORY_BAILIAN_REGIONS,
  MEMORY_EMBEDDING_MODES,
  MEMORY_RECALL_STRATEGIES,
} from './types.ts'
export { computeEbbinghausScore, MAX_BM25_CACHE, RECENT_HARD_BYTES, writeRecent } from './store.ts'
export { CueBuffer, CUE_PROMPT_THRESHOLD, MAX_CUE_BUFFER_ITEMS } from './cues.ts'
export { isKnowledgeBaseDuplicateText, matchesMultiTurnWrite, passesSemanticSafetyGate } from './authority.ts'
export { MIN_COSINE_SIMILARITY } from './semantic.ts'
export type { VectorCacheLike } from './vector-cache.ts'
export {
  applyRetrievalFeedback,
  CausalOutcomeTracker,
  DEFAULT_MEMO_HARNESS_KNOBS,
  defaultMemoHarnessState,
  evaluateTurnCausalOutcome,
  isVerificationToolCall,
  MAX_CAUSAL_EVALUATED_TURNS,
  parseMemoHarnessState,
} from './retrieval-harness.ts'
export type {
  CausalToolRecord,
  MemoHarnessKnobs,
  MemoHarnessState,
  MemoHarnessStats,
  RetrievalFeedbackEvent,
  RetrievalFeedbackKind,
  TurnCausalDecision,
  TurnCausalInput,
} from './retrieval-harness.ts'
export {
  assertSafeWorkspaceMetadataPaths,
  collectConcreteAnchoredPaths,
  extractAnchoredWorkspacePaths,
  MemoryCodeLivenessChecker,
  normalizeWorkspaceRelativePath,
} from './code-grounding.ts'
export type {
  CodeLivenessStatus,
  ExtractAnchoredWorkspacePathsInput,
  MemoryCodeLivenessCheckerOptions,
  SafeRelativePathResult,
  WorkspaceMetadataPathsInput,
} from './code-grounding.ts'
export {
  CANONICAL_TECH_SLOTS,
  evaluateSlotFirewall,
  extractSlotsFromText,
  formatActiveSlotProfileKey,
  resolveActiveSlotProfile,
  WorkspaceManifestCache,
} from './slot-firewall.ts'
export type {
  ActiveSlotProfile,
  CanonicalTechSlot,
  ResolveActiveSlotProfileParams,
  SlotExtractionOptions,
  SlotFirewallDecision,
  SlotValueSet,
} from './slot-firewall.ts'
export { MIN_BM25_SCORE, prepareBM25Tokens, STOP_HAN_CHARS } from './bm25.ts'
export type { WeightedToken } from './bm25.ts'
export {
  createMemoryEmbeddingResolver,
  readMemoryBailianKey,
  readRemoteEmbeddingKey,
  resolveBailianMemoryEmbedding,
  resolveLocalMemoryEmbedding,
  resolveRemoteMemoryEmbedding,
  validateMemoryEmbeddingOptions,
} from './embedding.ts'
export { computeRecordRevisionHash, enrichMemoryCardsWithModel, rerankRecallCandidates } from './llm-index.ts'
export type { MemoryLiveEmbeddingOptions, ResolvedMemoryEmbedding } from './embedding.ts'
export { consolidateCues, MemoryUiRemote } from './remote.ts'
export {
  advanceFsrsState,
  classifyTransferability,
  computeFsrsRetrievability,
  computeStudyReviewUrgency,
  createInitialFsrsState,
  extractDeterministicSlotKey,
  extractEntityKeys,
  isFsrsTrackedStudyRecord,
} from './fsrs.ts'
export { computeVersionCausalClosure, readCommitHead, readMemoryOpsSince } from './ops-log.ts'
export {
  computeCardRelativePath,
  resolveWorkspaceAnchors,
  sanitizePathSegment,
  scanLocalCardEdits,
  syncMaterializedCards,
} from './memory-cards.ts'
export {
  closeAllRuntimeDbs,
  closeRuntimeDb,
  createRuntimeVectorCache,
  DEFAULT_RUNTIME_DB_IDLE_CLOSE_MS,
  getRuntimeDbPoolStats,
  isRecordValidAtTime,
  MAX_OPEN_RUNTIME_DB_HANDLES,
  MAX_STALE_SUSPECT_CLOSURE,
  MemoryRuntimeDb,
  runBipartitePPR,
} from './runtime-db.ts'
export type { BipartitePprTemporalFilter, RuntimeDbPoolStats } from './runtime-db.ts'
export {
  computeMemRlProceduralMultiplier,
  isProceduralSkillCandidate,
  rerankProceduralCandidatesWithQValue,
} from './store-recall.ts'
export type { BM25CacheStats } from './store-recall.ts'
export { buildAutonomousRecoveryProposal, distillProceduralSkill, experienceCandidates } from './experience.ts'
export type { AutonomousRecoveryDraftInput, ExperienceCandidate, PlannedAutonomousRecoveryDraft } from './experience.ts'
export {
  classifyTurnCompartment,
  evaluateCompartmentForPassiveRecall,
  isUserCorrectionOrDissatisfaction,
} from './confirmation-policy.ts'
export type {
  CompartmentEvaluationResult,
  EvaluateCompartmentParams,
  TurnCompartment,
} from './confirmation-policy.ts'
export {
  AUTO_RECALL_CIRCUIT_BREAK_SCORE,
  CAUSAL_REGRESSION_DELTA,
  CAUSAL_VERIFIED_PASS_DELTA,
  CORE_MEMORY_CIRCUIT_BREAK_SCORE,
  UNADOPTED_UTILITY_FLOOR,
  UTILITY_MAX_SCORE,
  UTILITY_MIN_SCORE,
} from './store-usage.ts'
export { registerMemoryToolWithDeferral } from './tools.ts'
export {
  isLiveNonSubagentRoot,
  isSubagentExternallyTainted,
  registerSubagentMemoryProposeTool,
  renderSubagentWorkspaceSnapshot,
  resolveRootSessionId,
} from './subagent-bridge.ts'
export {
  buildMemoryTopicDirectory,
  MAX_INDEX_BUCKETS,
  MIN_INDEX_BUDGET_BYTES,
  MIN_OVERFLOW_FOR_INDEX,
  renderMemoryIndexBlock,
} from './memory-index-dir.ts'
export { buildSafeMergeProposalText, inspectMemoryHealth } from './memory-health.ts'
export type { InspectMemoryHealthParams } from './memory-health.ts'
export {
  hasEquivalentPendingMergeDraft,
  MAX_DREAM_HYGIENE_DRAFTS_PER_RUN,
  runDreamHygieneStaging,
} from './dream-hygiene.ts'
export type { DreamHygieneDraftSink, RunDreamHygieneStagingParams } from './dream-hygiene.ts'
export {
  computeAdoptedMemoryIds,
  computeBayesianReliabilityMultiplier,
  inferRecallQueryDomain,
  resolveHarnessKnobsForDomain,
} from './retrieval-harness.ts'

const embeddingModeSchema = z.union([...MEMORY_EMBEDDING_MODES]).volatile()
const localEmbeddingSchema = z.object({
  endpoint: z.string(),
  model: z.string().pattern(/\S/u),
  dimensions: z.number().step(1).min(1).max(8192),
}).extra('default', undefined).volatile()
const bailianEmbeddingSchema = z.object({
  region: z.union([...MEMORY_BAILIAN_REGIONS]).default('beijing'),
  model: z.union([...MEMORY_BAILIAN_MODELS]).default('text-embedding-v4'),
  authorizeGlobal: z.boolean().default(false),
  authorizeSession: z.boolean().default(false),
  workspaceIds: z.array(z.string().pattern(/\S/u).required()).default([]),
}).extra('default', undefined).volatile()
const remoteEmbeddingSchema = z.object({
  endpoint: z.string(),
  model: z.string().pattern(/\S/u),
  apiKeyEnv: z.string(),
  apiKey: z.string().role('secret'),
  dimensions: z.number().step(1).min(1).max(8192),
  authorizeGlobal: z.boolean().default(false),
  authorizeSession: z.boolean().default(false),
  workspaceIds: z.array(z.string().pattern(/\S/u).required()).default([]),
}).extra('default', undefined).volatile()
const recallStrategySchema = z.union([...MEMORY_RECALL_STRATEGIES]).volatile()

/**
 * Avenlo 记忆插件部署配置：支持下调近期投影硬顶，以及热切换的本地/百炼/通用远端混合检索与模型优先召回策略。
 */
export interface Config extends MemoryLimits {
  /** 记忆检索模式（缺省默认 `'lexical'`；支持运行期热切换）。 */
  readonly embeddingMode?: ReturnType<typeof embeddingModeSchema> | MemoryEmbeddingMode
  /** 本机环回嵌入配置（仅限 `127.0.0.1` / `localhost` / `[::1]`，禁内嵌凭据）。 */
  readonly localEmbedding?: ReturnType<typeof localEmbeddingSchema> | Partial<MemoryLocalEmbeddingSettings>
  /** 阿里云百炼云端嵌入配置及三域显式授权范围。 */
  readonly bailianEmbedding?: ReturnType<typeof bailianEmbeddingSchema> | Partial<MemoryBailianEmbeddingSettings>
  /** 通用 OpenAI 兼容远端嵌入配置及三域显式授权范围。 */
  readonly remoteEmbedding?: ReturnType<typeof remoteEmbeddingSchema> | Partial<MemoryRemoteEmbeddingSettings>
  /** 模型优先召回策略（`model-first` / `embedding-only` / `lexical`；缺省 `'lexical'` 保持离线单测零外网）。 */
  readonly recallStrategy?: ReturnType<typeof recallStrategySchema> | MemoryRecallStrategy
}
/**
 * Avenlo 记忆插件配置 Schema。
 */
export const Config = z.object({
  maxRecentItems: z.number().step(1).min(1).max(8).default(8),
  maxRecentBytes: z.number().step(1).min(64).max(4096).default(4096),
  embedding: z.object({
    baseUrl: z.string(),
    model: z.string(),
    apiKey: z.string().role('secret'),
    dimensions: z.number().step(1).min(1).max(8192),
  }),
  embeddingMode: embeddingModeSchema,
  localEmbedding: localEmbeddingSchema,
  bailianEmbedding: bailianEmbeddingSchema,
  remoteEmbedding: remoteEmbeddingSchema,
  recallStrategy: recallStrategySchema,
})
export const name = 'avenlo-memory'
export const inject = ['systemPrompt']
/** 缺少 `sessionQuery` 时单会话内存观察事件镜像硬顶；超限即释放缓冲并按来源不完整 Fail-Closed。 */
export const MAX_FALLBACK_OBSERVED_EVENTS = 2_000

/**
 * 在本 Host fiber 打开唯一存储和 provider；Agent 生命周期登记长期记忆与经历工具。
 * @param ctx - 插件运行时 Cordis 上下文。
 * @param config - 近期硬顶与热切换向量检索配置。
 */
export async function apply(ctx: Context, config: Config = {}): Promise<void> {
  const lifetime = new AbortController()
  const COMPACTION_CONSOLIDATE_DEBOUNCE_MS = 1200
  const COMPACTION_CONSOLIDATE_RETRY_MS = 3000
  const MAX_COMPACTION_CONSOLIDATE_ATTEMPTS = 3
  const pendingCompactionConsolidations = new Map<SessionId, { attempts: number }>()
  const compactionTimers = new Map<SessionId, ReturnType<typeof setTimeout>>()
  const clearCompactionConsolidation = (sessionId: SessionId): void => {
    pendingCompactionConsolidations.delete(sessionId)
    const timer = compactionTimers.get(sessionId)
    if (timer !== undefined) {
      clearTimeout(timer)
      compactionTimers.delete(sessionId)
    }
  }
  let vectorWarmupTimer: ReturnType<typeof setTimeout> | undefined
  let modelIndexWarmupTimer: ReturnType<typeof setTimeout> | undefined
  let deferredAnchorTimer: ReturnType<typeof setTimeout> | undefined
  let modelIndexWarmupCtrl: AbortController | undefined
  let modelIndexWarmupInFlight = false
  let initialWarmupScheduled = false
  const failedModelIndexAttempts = new Map<string, ModelIndexRetryState>()
  const inFlightTasks = new Set<Promise<unknown>>()
  const trackInFlight = <T>(task: Promise<T>): Promise<T> => {
    const tracked = task.then(
      () => {
        inFlightTasks.delete(tracked)
      },
      () => {
        inFlightTasks.delete(tracked)
      },
    )
    inFlightTasks.add(tracked)
    return task
  }
  const lifecycle: {
    store?: MemoryStore
    abortSessionControllers?: () => void
    clearPluginState?: () => void
  } = {}
  const isLifetimeDisposed = (): boolean => lifetime.signal.aborted
  let teardownPromise: Promise<void> | undefined
  const abortTimersAndLifetime = (): void => {
    if (deferredAnchorTimer !== undefined) {
      clearTimeout(deferredAnchorTimer)
      deferredAnchorTimer = undefined
    }
    if (vectorWarmupTimer !== undefined) {
      clearTimeout(vectorWarmupTimer)
      vectorWarmupTimer = undefined
    }
    if (modelIndexWarmupTimer !== undefined) {
      clearTimeout(modelIndexWarmupTimer)
      modelIndexWarmupTimer = undefined
    }
    modelIndexWarmupCtrl?.abort(new Error('avenlo-memory disposed'))
    modelIndexWarmupCtrl = undefined
    failedModelIndexAttempts.clear()
    for (const timer of compactionTimers.values()) clearTimeout(timer)
    compactionTimers.clear()
    pendingCompactionConsolidations.clear()
    lifecycle.abortSessionControllers?.()
    lifetime.abort(new Error('avenlo-memory disposed'))
  }
  const runOrderedTeardown = (): Promise<void> => {
    if (teardownPromise !== undefined) return teardownPromise
    teardownPromise = (async () => {
      // Cordis ctx.effect 按 LIFO 逆序卸载；收拢为统一幂等的四段式 teardown，严防倒序先关库再触发在途 finally 重开句柄：
      // ① 立即中止 lifetime、定时器与会话级 AbortController，阻断新任务与新租约；
      abortTimersAndLifetime()
      // ② 排空全部已登记的插件级在途异步任务（consolidateCues / consolidateDream / 预热 / 恢复 / cue 写入）；
      while (inFlightTasks.size > 0) {
        await Promise.allSettled([...inFlightTasks])
      }
      // ③ 清理插件内存状态并刷盘、等待 Store 串行队列完全空闲；
      lifecycle.clearPluginState?.()
      if (lifecycle.store !== undefined) {
        await lifecycle.store.flushDirtyUsageStats().catch(() => {})
        await lifecycle.store.idle()
        // ④ 最后关闭 Store 与 RuntimeDb 句柄池。
        lifecycle.store.close()
      }
    })()
    return teardownPromise
  }
  // 注册幂等兜底 effect：若插件在 apply() await 阶段被提前卸载，确保同样按有序 teardown 清理已打开的 store。
  // 正常路径下末尾注册的 ctx.effect 会依据 Cordis LIFO 规则最先执行并完成全部四步。
  ctx.effect(() => () => runOrderedTeardown())
  const readLaunchEnv = (envName: string): string | undefined => {
    const launchEnv: unknown = (ctx as { get(key: string): unknown }).get('launchEnvironment')
    if (typeof launchEnv !== 'object' || launchEnv === null) return undefined
    const getFn: unknown = Reflect.get(launchEnv, 'get')
    if (typeof getFn !== 'function') return undefined
    const entry: unknown = Reflect.apply(getFn, launchEnv, [envName])
    if (typeof entry === 'object' && entry !== null) {
      const value: unknown = Reflect.get(entry, 'value')
      if (typeof value === 'string' && value.trim().length > 0) return value
    }
    return undefined
  }
  const readBailianKey = () => readMemoryBailianKey(ctx.get('credentials'), process.env, readLaunchEnv)
  const getRecallStrategy = (): MemoryRecallStrategy => {
    const raw: unknown = config.recallStrategy
    const value: unknown = typeof raw === 'object' && raw !== null && 'get' in raw && typeof raw.get === 'function'
      ? Reflect.apply(raw.get, raw, [])
      : raw
    return value === 'model-first' || value === 'embedding-only' || value === 'lexical' ? value : 'lexical'
  }
  const resolveEmbedding = createMemoryEmbeddingResolver(config, {
    isWorkspaceRegistered: wsId => ctx.get('workspaceRegistry')?.get(WorkspaceId(wsId)) !== undefined,
    readBailianKey,
    readRemoteKey: settings => readRemoteEmbeddingKey(settings, ctx.get('credentials'), process.env, readLaunchEnv),
  })
  const digestSubscribers = new Set<(items: readonly MemoryPetDigestItem[]) => void>()
  let cachedDigest: {
    readonly items: readonly MemoryPetDigestItem[]
    readonly builtAt: number
    readonly nextStaleAt: number
  } | undefined
  const refreshDigest = () => {
    if (lifetime.signal.aborted) {
      cachedDigest = { items: [], builtAt: Date.now(), nextStaleAt: Number.POSITIVE_INFINITY }
      return
    }
    const now = Date.now()
    cachedDigest = { builtAt: now, ...store.getPetDigestSnapshot(now) }
    for (const listener of [...digestSubscribers]) {
      try {
        listener(cachedDigest.items)
      } catch (listenerError) {
        // 隔离下游桌宠订阅者异常，防止阻断主记忆状态提交通知链。
        void listenerError
      }
    }
  }
  const subagentProjections = new Map<Agent, {
    readonly rootSessionId: SessionId
    snapshotInjected: boolean
    readonly projectedIds: Set<MemoryId>
    readonly invalidatedIds: Set<MemoryId>
    readonly revokedByForget: Set<MemoryId>
    inheritedPrivacy: boolean
  }>()
  const rootCoreProjections = new Map<SessionId, {
    replaceGeneration: number
    workspaceId: string | undefined
    maxRecentBytes: number
    lens: SessionMemoryLens
    announcedLens: SessionMemoryLens
    frozenCoreText: string
    baselineCommitted: boolean
    hasUntrackedHistoryRecall: boolean
    readonly deliveredCoreIds: Set<MemoryId>
    readonly deliveredRecalledIds: Set<MemoryId>
    readonly truncatedCoreIds: Set<MemoryId>
    readonly deliveredSnippets: Map<MemoryId, string>
    readonly invalidatedKinds: Map<MemoryId, 'forget' | 'correct' | 'undo' | 'revert'>
  }>()
  const pendingRootDeltaCommits = new Map<SessionId, {
    readonly messageId: string
    readonly replaceGeneration: number
    readonly workspaceId: string | undefined
    readonly maxRecentBytes: number
    readonly removedIds: readonly MemoryId[]
    readonly addedEntries: readonly {
      readonly id: MemoryId
      readonly snippet: string
      readonly truncated: boolean
    }[]
  }>()
  const lastZeroHitPreRecall = new Map<SessionId, { readonly query: string; readonly at: number }>()
  const recentSearchHitsBySession = new Map<SessionId, Set<MemoryId>>()
  const lastTurnRecalledIdsBySession = new Map<SessionId, readonly MemoryId[]>()
  const pendingTurnRecalledIdsBySession = new Map<SessionId, readonly MemoryId[]>()
  const turnHelpfulCandidates = new Map<SessionId, Set<MemoryId>>()
  const turnAdoptionSignals = new Map<SessionId, {
    turn: number
    readonly assistantParts: string[]
    readonly toolArgParts: string[]
  }>()
  const taintedSessions = new Set<string>()
  const trustedRelayMsgIds = new Set<string>()
  const recordTrustedRelayMessage = (msgId: string): void => {
    trustedRelayMsgIds.add(msgId)
    while (trustedRelayMsgIds.size > 512) {
      const oldest = trustedRelayMsgIds.values().next()
      if (oldest.done) break
      trustedRelayMsgIds.delete(oldest.value)
    }
  }
  const anchoredWorkspacePaths = new Map<string, string>()
  const scheduleVectorWarmup = () => {
    if (lifetime.signal.aborted) return
    if (store.getResolvedEmbedding().mode === 'lexical') return
    if (vectorWarmupTimer !== undefined) clearTimeout(vectorWarmupTimer)
    vectorWarmupTimer = setTimeout(() => {
      vectorWarmupTimer = undefined
      if (lifetime.signal.aborted || store.getResolvedEmbedding().mode === 'lexical') return
      void trackInFlight(store.warmVectorsAsync(lifetime.signal, 32).catch(() => {}))
    }, 1500)
    vectorWarmupTimer.unref()
  }
  const scheduleModelIndexWarmup = () => {
    if (lifetime.signal.aborted) return
    if (getRecallStrategy() !== 'model-first') return
    if (modelIndexWarmupTimer !== undefined) clearTimeout(modelIndexWarmupTimer)
    modelIndexWarmupTimer = setTimeout(() => {
      modelIndexWarmupTimer = undefined
      if (lifetime.signal.aborted || modelIndexWarmupInFlight || getRecallStrategy() !== 'model-first') return
      const agents = ctx.get('agents')
      const idleRoot = agents?.roots().find(candidate =>
        isLiveNonSubagentRoot(agents, candidate)
        && candidate.status === 'idle'
        && candidate.inbox.nextTurn.length + candidate.inbox.nextStep.length === 0,
      )
      if (idleRoot === undefined) return
      let view: ReturnType<typeof memoryView>
      try {
        view = memoryView(ctx, idleRoot.session.id)
      } catch {
        return
      }
      modelIndexWarmupInFlight = true
      const warmupCtrl = new AbortController()
      modelIndexWarmupCtrl = warmupCtrl
      const warmupSignal = AbortSignal.any([lifetime.signal, warmupCtrl.signal])
      void trackInFlight(enrichMemoryCardsWithModel({
        ctx,
        agent: idleRoot,
        store,
        view,
        signal: warmupSignal,
        maxBatch: 8,
        failedAttempts: failedModelIndexAttempts,
      }).catch(() => {}).finally(() => {
        if (modelIndexWarmupCtrl === warmupCtrl) modelIndexWarmupCtrl = undefined
        modelIndexWarmupInFlight = false
      }))
    }, 3000)
    modelIndexWarmupTimer.unref()
  }
  const syncRegisteredWorkspaceAnchors = () => {
    if (lifetime.signal.aborted) return
    const registry = ctx.get('workspaceRegistry')
    const workspaces = typeof registry?.list === 'function' ? registry.list() : []
    for (const ws of workspaces) {
      const wsPath = ws.path
      if (typeof wsPath !== 'string' || wsPath.trim().length === 0) continue
      store.registerWorkspaceRoot(ws.id, wsPath)
      if (anchoredWorkspacePaths.get(ws.id) === wsPath) continue
      anchoredWorkspacePaths.set(ws.id, wsPath)
      void trackInFlight(resolveWorkspaceAnchors(wsPath)
        .then((identity) => {
          if (!lifetime.signal.aborted) store.registerWorkspaceAnchor(ws.id, identity)
        })
        .catch(() => {}))
    }
  }
  const store = await MemoryStore.open(
    dshHomePath('avenlo', 'memory'),
    config,
    (sessionId) => {
      lifetime.signal.throwIfAborted()
      const agents = ctx.get('agents')
      if (isPetEphemeralSession(sessionId)) {
        const hasLiveRoot = agents?.roots().some(candidate => isLiveNonSubagentRoot(agents, candidate)) ?? false
        if (!hasLiveRoot) throw new Error('memory: 操作所属根会话已不在当前运行中。')
        return { sessionId }
      }
      const agent = agents?.list().find(agent => agent.session.id === sessionId)
      if (!isLiveNonSubagentRoot(agents, agent)) throw new Error('memory: 操作所属根会话已不在当前运行中。')
      return memoryView(ctx, sessionId)
    },
    (detail) => {
      if (!lifetime.signal.aborted) {
        const affectedSet = new Set<MemoryId>(detail.affectedIds ?? [])
        for (const proj of subagentProjections.values()) {
          for (const id of proj.projectedIds) {
            if (affectedSet.has(id) || store.get(id) === undefined) {
              proj.projectedIds.delete(id)
              proj.invalidatedIds.add(id)
              if (detail.kind === 'forget') proj.revokedByForget.add(id)
            }
          }
        }
        for (const rootProj of rootCoreProjections.values()) {
          for (const id of rootProj.deliveredCoreIds) {
            if (affectedSet.has(id) || store.get(id) === undefined) {
              const isUndoRestore = (detail.kind === 'undo' || detail.kind === 'revert')
                && store.findActiveReplacement(id) !== undefined
              if (affectedSet.has(id) || isUndoRestore || !rootProj.invalidatedKinds.has(id)) {
                rootProj.invalidatedKinds.set(id, detail.kind)
              }
            }
          }
        }
        if (affectedSet.size > 0 && (detail.kind === 'correct' || detail.kind === 'forget')) {
          const matchedRecalled = new Set<MemoryId>()
          for (const hitSet of recentSearchHitsBySession.values()) {
            for (const id of affectedSet) {
              if (hitSet.has(id)) {
                matchedRecalled.add(id)
                hitSet.delete(id)
              }
            }
          }
          for (const helpfulSet of turnHelpfulCandidates.values()) {
            for (const id of affectedSet) helpfulSet.delete(id)
          }
          if (matchedRecalled.size > 0) {
            store.recordRetrievalFeedback({
              kind: detail.kind === 'forget' ? 'noise_dismissed' : 'correction_after_recall',
              recordIds: [...matchedRecalled],
            })
          }
        }
        refreshDigest()
        if (detail.kind === 'correct') {
          scheduleModelIndexWarmup()
        }
        ctx.emit('avenlo/memory-changed', detail)
      }
    },
    (detail) => {
      if (!lifetime.signal.aborted) {
        refreshDigest()
        if (detail.kind === 'remember' || detail.kind === 'approve') {
          scheduleVectorWarmup()
          scheduleModelIndexWarmup()
        }
        ctx.emit('avenlo/memory-updated', detail)
      }
    },
    resolveEmbedding,
    () => {
      if (!lifetime.signal.aborted) refreshDigest()
    },
  )
  lifecycle.store = store
  lifetime.signal.throwIfAborted()
  store.setRecallStrategyResolver(getRecallStrategy)
  store.setWorkspaceRootResolver((wsId) => {
    const registry = ctx.get('workspaceRegistry')
    if (registry === undefined) return undefined
    const ws = typeof registry.get === 'function'
      ? registry.get(wsId)
      : (typeof registry.list === 'function' ? registry.list().find(item => item.id === wsId) : undefined)
    const wsPath = ws?.path
    return typeof wsPath === 'string' && wsPath.trim().length > 0 ? wsPath : undefined
  })
  syncRegisteredWorkspaceAnchors()
  deferredAnchorTimer = setTimeout(() => {
    deferredAnchorTimer = undefined
    if (!lifetime.signal.aborted) syncRegisteredWorkspaceAnchors()
  }, 0)
  deferredAnchorTimer.unref()
  const causalTracker = new CausalOutcomeTracker()
  const pendingMutatingToolCalls = new Set<string>()
  const MUTATING_WORKSPACE_TOOL_RE = new RegExp(
    '(?:write|edit|patch|delete|remove|unlink|rename|move|create|apply_edits|shell|bash|exec|run_command|run_code)',
    'iu',
  )
  const invalidateLivenessForSession = (sessionId: SessionId) => {
    let wsId: WorkspaceId | undefined
    try {
      wsId = memoryView(ctx, sessionId).workspaceId
    } catch {
      wsId = undefined
    }
    const wsRoot = store.resolveWorkspaceRoot(wsId)
    store.invalidateCodeLivenessCache(wsRoot)
  }
  const scheduleInitialWarmupOnce = (): void => {
    if (initialWarmupScheduled || lifetime.signal.aborted) return
    initialWarmupScheduled = true
    scheduleVectorWarmup()
    scheduleModelIndexWarmup()
  }
  ctx.on('internal/config', function (this: Fiber, _raw, next) {
    const raw: unknown = next()
    if (this !== ctx.fiber || lifetime.signal.aborted) return raw
    validateMemoryEmbeddingOptions(Config(raw as Parameters<typeof Config>[0]))
    store.notifyConfigChanged()
    scheduleVectorWarmup()
    scheduleModelIndexWarmup()
    return raw
  })
  ctx.on('loader/volatile-update', () => {
    if (lifetime.signal.aborted) return
    store.notifyConfigChanged()
    scheduleVectorWarmup()
    scheduleModelIndexWarmup()
  })
  lifetime.signal.throwIfAborted()
  const host = new MemoryHost(store, (request) => {
    const questions = ctx.get('userQuestions')
    if (questions === undefined) throw new Error('NO_PROVIDER: 当前运行组合没有用户问答提供方，草稿保持未批准。')
    return questions.ask(request)
  })
  ctx.provide('avenloMemoryRead', createScopedMemoryRead(ctx, store, lifetime.signal))
  ctx.provide('avenloMemoryContext', {
    renderForSession: (sessionId: string): string => {
      if (lifetime.signal.aborted) return ''
      const agents = ctx.get('agents')
      const agent = agents?.list().find(candidate => candidate.session.id === sessionId)
      if (agent === undefined || !isLiveNonSubagentRoot(agents, agent)) return ''
      try {
        const view = store.applySessionPolicyToView(memoryView(ctx, agent.session.id))
        const visibleSeqs = getVisibleSeqs(agent.session)
        const maxTotalChars = 1200
        const maxTotalBytes = 3600
        const summary = store.renderVoiceSummary(view, 10, 900)
        const sepChars = summary.length > 0 ? 1 : 0
        const remainingChars = maxTotalChars - summary.length - sepChars
        if (remainingChars <= 0) return summary.slice(0, maxTotalChars)
        const summaryBytes = Buffer.byteLength(summary, 'utf8')
        const remainingBytes = Math.max(0, Math.min(maxTotalBytes - summaryBytes - sepChars, remainingChars * 3))
        let recent = remainingBytes > 0
          ? store.renderRecent(agent.session.id, visibleSeqs, view, remainingBytes, { excludeDomains: ['project', 'study'] })
          : ''
        if (recent.length > remainingChars) {
          const scaledBytes = Math.min(
            remainingBytes - 1,
            Math.floor((Buffer.byteLength(recent, 'utf8') * remainingChars) / recent.length),
          )
          recent = scaledBytes > 0
            ? store.renderRecent(agent.session.id, visibleSeqs, view, scaledBytes, { excludeDomains: ['project', 'study'] })
            : ''
          if (recent.length > remainingChars) {
            recent = store.renderRecent(agent.session.id, visibleSeqs, view, remainingChars, { excludeDomains: ['project', 'study'] })
          }
        }
        return [summary, recent].filter(Boolean).join('\n')
      } catch {
        return ''
      }
    },
  })
  const pendingShadows = new Map<SessionId, Set<number>>()
  const liveObservedEvents = new Map<SessionId, SessionEvent[]>()
  const overflowedObservedSessions = new Set<SessionId>()
  const sessionRecallTexts = new Map<SessionId, Map<number, readonly string[]>>()
  const hydratedRecallSessions = new Set<SessionId>()
  const observe = async (sessionId: SessionId, signal: AbortSignal) => {
    lifetime.signal.throwIfAborted()
    signal.throwIfAborted()
    const query = ctx.get('sessionQuery')
    if (query !== undefined) {
      return query.observeSession(sessionId, { signal, projectionMode: 'none' })
    }
    const session = ctx.get('sessions')?.get(sessionId)
    if (session === undefined) throw new Error('memory: 当前会话不可观察。')
    if (overflowedObservedSessions.has(sessionId)) {
      throw new Error('memory: 当前会话的来源记录不完整（超出无 sessionQuery 镜像上限）。')
    }
    const events = liveObservedEvents.get(sessionId) ?? []
    const observedFrom = events[0]?.seq ?? session.seq
    // 最小 Host 仅能观察已挂载后的事件。授权判断需要覆盖完整的会话自有历史。
    if (observedFrom > session.inheritedEventCount || observedFrom + events.length !== session.seq) {
      throw new Error('memory: 当前会话的来源记录不完整。')
    }
    return {
      events: [...events],
      inheritedEventCount: session.inheritedEventCount,
      [Symbol.dispose]() {},
    }
  }
  ctx.provide('avenloMemoryDigest', {
    getPetDigest: (now = Date.now(), options?: MemoryPetDigestOptions) => {
      if (lifetime.signal.aborted) return []
      const safeNow = Number.isFinite(now) ? now : Date.now()
      if (options !== undefined) {
        return store.getPetDigest(safeNow, options)
      }
      if (
        cachedDigest === undefined
        || safeNow >= cachedDigest.nextStaleAt
        || safeNow < cachedDigest.builtAt
      ) {
        cachedDigest = { builtAt: safeNow, ...store.getPetDigestSnapshot(safeNow) }
      }
      return cachedDigest.items
    },
    subscribe: (listener) => {
      if (lifetime.signal.aborted) return () => {}
      digestSubscribers.add(listener)
      return () => { digestSubscribers.delete(listener) }
    },
  })
  ctx.provide('avenloMemoryConsolidate', {
    hasUnconsolidatedCues: (sessionId?: string) => (lifetime.signal.aborted ? false : store.getCueStatus(sessionId).count > 0),
    needsHygieneConsolidation: (sessionId?: string) => {
      if (lifetime.signal.aborted) return false
      const view = sessionId !== undefined && sessionId.trim().length > 0 && !sessionId.startsWith('avenlo-pet:')
        ? memoryView(ctx, sessionId as SessionId)
        : undefined
      const pendingHygieneDrafts = store.drafts().filter(draft => draft.draftReason === 'dream-hygiene').length
      if (pendingHygieneDrafts >= 3) return false
      const health = store.inspectHealth(view)
      return health.duplicates.length > 0
    },
    consolidateDream: async (sessionId: string, dayOrSignal?: string | AbortSignal, signal?: AbortSignal) => {
      const dreamDay = typeof dayOrSignal === 'string' ? dayOrSignal : undefined
      const callerSignal = typeof dayOrSignal === 'object' ? dayOrSignal : signal
      const combined = callerSignal === undefined ? lifetime.signal : AbortSignal.any([lifetime.signal, callerSignal])
      return trackInFlight(consolidateCues({
        ctx,
        store,
        sessionId,
        trigger: 'dream',
        ...(dreamDay === undefined ? {} : { dreamDay }),
        signal: combined,
        observe,
        recallStrategy: getRecallStrategy(),
        trackBackgroundTask: trackInFlight,
      }))
    },
    recordEphemeralCue: async (payload) => {
      if (isLifetimeDisposed()) return undefined
      const added = await trackInFlight(store.recordEphemeralCue(payload, lifetime.signal))
      if (added !== undefined && !isLifetimeDisposed()) refreshDigest()
      return added
    },
    listPendingPetSessionIds: () => (lifetime.signal.aborted ? [] : store.listPendingPetSessionIds()),
  })
  new MemoryUiRemote(ctx, store, host, lifetime.signal, observe, getRecallStrategy, trackInFlight)
  const visibleSeqsCache = new WeakMap<
    Agent['session'],
    {
      readonly nodesRef: readonly number[]
      readonly length: number
      readonly lastSeq: number | undefined
      readonly replaceGeneration: number
      readonly seqs: ReadonlySet<number>
    }
  >()
  const getVisibleSeqs = (session: Agent['session']): ReadonlySet<number> => {
    const surface = session.surface
    const nodes = surface.nodes
    const length = nodes.length
    const lastSeq = length > 0 ? nodes[length - 1] : undefined
    const replaceGeneration = surface.replaceGeneration
    const cached = visibleSeqsCache.get(session)
    if (
      cached !== undefined
      && cached.nodesRef === nodes
      && cached.length === length
      && cached.lastSeq === lastSeq
      && cached.replaceGeneration === replaceGeneration
    ) {
      return cached.seqs
    }
    const seqs = new Set<number>(nodes)
    visibleSeqsCache.set(session, { nodesRef: nodes, length, lastSeq, replaceGeneration, seqs })
    return seqs
  }
  const hasPriorHistoryRecallOnSurface = (session: Agent['session']): boolean => {
    const surfaceMessages = session.deriveSurfaceMessages()
    for (const entry of surfaceMessages) {
      const kind: string = entry.message.source.kind
      if (kind === name && entry.message.content.some(block => block.type === 'text' && block.text.includes('<recalled_memory>'))) {
        return true
      }
      if (entry.message.role === 'tool' && entry.message.content.some(block => block.type === 'text' && block.text.includes('"records":'))) {
        return true
      }
    }
    return false
  }
  const hasCommittedCoreOnSurface = (session: Agent['session'], coreText: string): boolean => {
    if (coreText.length === 0) return true
    const surfaceMessages = session.deriveSurfaceMessages()
    for (let idx = surfaceMessages.length - 1; idx >= 0; idx -= 1) {
      const entry = surfaceMessages[idx]
      if (entry === undefined) continue
      const entrySourceKind: string = entry.message.source.kind
      if (entrySourceKind !== 'runtime-context') continue
      return entry.message.content.some(block => block.type === 'text' && block.text.includes(coreText))
    }
    return false
  }
  ctx.systemPrompt.context({
    name: 'avenlo-memory:recent', order: 230, required: true, interpolate: false,
    text: (context) => {
      if (lifetime.signal.aborted) return ''
      const agent = context.agent
      const agents = ctx.get('agents')
      if (agent === undefined || !isLiveNonSubagentRoot(agents, agent)) return ''
      syncRegisteredWorkspaceAnchors()
      const visibleSeqs = getVisibleSeqs(agent.session)
      const view = store.applySessionPolicyToView(memoryView(ctx, agent.session.id))
      const currentLens: SessionMemoryLens = view.lens ?? 'full'
      const maxRecentBytes = config.maxRecentBytes ?? 4096
      const replaceGeneration = agent.session.surface.replaceGeneration
      const workspaceKey = view.workspaceId === undefined ? undefined : String(view.workspaceId)
      const existing = rootCoreProjections.get(agent.session.id)
      if (currentLens === 'incognito' && (existing === undefined || !existing.baselineCommitted)) {
        return ''
      }
      if (
        existing === undefined
        || !existing.baselineCommitted
        || existing.replaceGeneration !== replaceGeneration
        || existing.workspaceId !== workspaceKey
        || existing.maxRecentBytes !== maxRecentBytes
      ) {
        pendingRootDeltaCommits.delete(agent.session.id)
        const firstTurnQuery = context.pendingUserTexts?.join('\n').trim()
        const snap = store.renderStableContextSnapshot(
          agent.session.id,
          visibleSeqs,
          view,
          maxRecentBytes,
          firstTurnQuery !== undefined && firstTurnQuery.length > 0 ? { query: firstTurnQuery } : undefined,
        )
        const prevDeliveredRecalled = new Set<MemoryId>(existing?.deliveredRecalledIds ?? [])
        if (existing !== undefined && existing.baselineCommitted) {
          for (const id of existing.deliveredCoreIds) prevDeliveredRecalled.add(id)
        }
        const hasUntrackedHistoryRecall = existing === undefined
          ? hasPriorHistoryRecallOnSurface(agent.session)
          : (
            existing.hasUntrackedHistoryRecall
            || (existing.replaceGeneration !== replaceGeneration && hasPriorHistoryRecallOnSurface(agent.session))
          )
        rootCoreProjections.set(agent.session.id, {
          replaceGeneration,
          workspaceId: workspaceKey,
          maxRecentBytes,
          lens: currentLens,
          announcedLens: currentLens,
          frozenCoreText: snap.coreText,
          baselineCommitted: hasCommittedCoreOnSurface(agent.session, snap.coreText),
          hasUntrackedHistoryRecall,
          deliveredCoreIds: new Set(snap.coreIds),
          deliveredRecalledIds: prevDeliveredRecalled,
          truncatedCoreIds: new Set(),
          deliveredSnippets: new Map(snap.coreSnippets),
          invalidatedKinds: new Map(),
        })
        return snap.text
      }
      // 根会话 KV-Cache 前缀冻结：保持首次捕获的 <core_memory> 字节纹丝不动，中途变更由 <memory_invalidation> 与 <recalled_memory> 增量传达。
      return store.renderStableWithFrozenCore(agent.session.id, visibleSeqs, view, existing.frozenCoreText, maxRecentBytes)
    },
  })
  const TRIVIAL_PRE_RECALL_QUERIES = new Set([
    '继续', '继续吧', '好的', '好', '嗯', '嗯嗯', '行', '是的', '对', '收到', '谢谢', '可以',
    'ok', 'okay', 'yes', 'yep', 'sure', 'continue', 'go on', 'thanks', 'thx', 'nice', 'cool',
  ])

  function isTrivialPreRecallQuery(text: string): boolean {
    const normalized = text
      .trim()
      .replaceAll(/[。，,！!？?.…~～\s]+$/gu, '')
      .toLowerCase()
    return normalized.length < 2 || TRIVIAL_PRE_RECALL_QUERIES.has(normalized)
  }

  type RecallMessageLike = {
    readonly source: { readonly kind: string; readonly form?: unknown }
    readonly content: readonly { readonly type: string; readonly text?: string }[]
  }

  function extractRecallTexts(message: RecallMessageLike): readonly string[] | undefined {
    if (message.source.kind !== name || message.source.form !== 'recall') return undefined
    const extracted: string[] = []
    for (const block of message.content) {
      if (block.type !== 'text' || typeof block.text !== 'string') continue
      const match = /<recalled_memory>\s*([\s\S]*?)\s*<\/recalled_memory>/u.exec(block.text)
      const jsonText = match?.[1]?.trim()
      if (jsonText === undefined || jsonText.length === 0) continue
      try {
        const parsed: unknown = JSON.parse(jsonText)
        if (!Array.isArray(parsed)) continue
        for (const entry of parsed as unknown[]) {
          if (typeof entry !== 'object' || entry === null) continue
          const candidate = entry as { readonly text?: unknown }
          if (typeof candidate.text !== 'string') continue
          const cleaned = candidate.text.trim()
          if (cleaned.length > 0) extracted.push(cleaned)
        }
      } catch {
        // Ignore non-JSON test fixtures cleanly.
      }
    }
    return extracted
  }

  function recordRecallCache(sessionId: SessionId, seq: number, texts: readonly string[]): void {
    let bySeq = sessionRecallTexts.get(sessionId)
    if (bySeq === undefined) {
      bySeq = new Map()
      sessionRecallTexts.set(sessionId, bySeq)
    }
    bySeq.set(seq, texts)
    while (bySeq.size > 64) {
      const oldest = bySeq.keys().next()
      if (oldest.done) break
      bySeq.delete(oldest.value)
    }
  }

  async function extractRecentlyRecalledTexts(
    agent: Agent,
    messages: readonly RecallMessageLike[],
    combinedSignal: AbortSignal,
  ): Promise<ReadonlySet<string>> {
    const texts = new Set<string>()
    let inspected = 0
    const nodes = agent.session.surface.nodes
    if (nodes.length > 0 && !hydratedRecallSessions.has(agent.session.id)) {
      hydratedRecallSessions.add(agent.session.id)
      const query = ctx.get('sessionQuery')
      const lastSeq = nodes[nodes.length - 1]
      if (query !== undefined && lastSeq !== undefined) {
        try {
          const window = await query.readEvent(
            { sessionId: agent.session.id, seq: lastSeq, before: Math.min(200, Number(lastSeq)) },
            combinedSignal,
          )
          for (const event of window.events) {
            if (event.type !== 'user/message') continue
            const extracted = extractRecallTexts(event.data)
            if (extracted !== undefined) {
              recordRecallCache(agent.session.id, Number(event.seq), extracted)
            }
          }
        } catch (readError) {
          // Unpersisted or disposed sessions fall back cleanly to live session/event cache and step messages.
          void readError
        }
      }
    }
    const cached = sessionRecallTexts.get(agent.session.id)
    if (cached !== undefined && cached.size > 0 && nodes.length > 0) {
      for (let idx = nodes.length - 1; idx >= 0 && inspected < 64; idx -= 1) {
        const seq = nodes[idx]
        if (seq === undefined) continue
        const cachedTexts = cached.get(Number(seq))
        if (cachedTexts === undefined) continue
        inspected += 1
        for (const item of cachedTexts) texts.add(item)
      }
    }
    for (let idx = messages.length - 1; idx >= 0 && inspected < 64; idx -= 1) {
      const message = messages[idx]
      if (message === undefined) continue
      const extracted = extractRecallTexts(message)
      if (extracted === undefined) continue
      inspected += 1
      for (const item of extracted) texts.add(item)
    }
    return texts
  }

  ctx.on('agent/pre-step', async ({ agent, messages, signal }, next): Promise<PreStepDecision> => {
    const decision = await next()
    if (decision.kind !== 'enter' || signal.aborted || lifetime.signal.aborted) return decision
    const subProj = subagentProjections.get(agent)
    if (subProj !== undefined) {
      const extraBlocks: string[] = []
      if (!subProj.snapshotInjected) {
        subProj.snapshotInjected = true
        // fork 子代理已继承父会话前缀，不再重复注入避免浪费上下文；仅向独立 spawn/teammate 注入最小只读工作区快照。
        if (agent.session.inheritedEventCount === 0) {
          try {
            const rootView = memoryView(ctx, subProj.rootSessionId)
            const snap = renderSubagentWorkspaceSnapshot(store, rootView, 2048)
            if (snap.text.length > 0) {
              for (const id of snap.projectedIds) subProj.projectedIds.add(id)
              extraBlocks.push(snap.text)
            }
          } catch {
            // Ignore unresolved root workspace cleanly.
          }
        }
      }
      if (subProj.invalidatedIds.size > 0) {
        const revoked = [...subProj.invalidatedIds]
        subProj.invalidatedIds.clear()
        subProj.revokedByForget.clear()
        extraBlocks.push(`<memory_invalidation>\n以下先前参考的工作区记忆已被用户撤销或更改，请勿继续作为约束依据：${revoked.join(', ')}\n</memory_invalidation>`)
      }
      if (extraBlocks.length === 0) return decision
      return {
        ...decision,
        messages: [
          ...decision.messages,
          createUserMessage({
            content: [{ type: 'text', text: extraBlocks.join('\n') }],
            source: { kind: name, form: 'notice', summary: 'subagent workspace memory snapshot' },
          }),
        ],
      }
    }
    const agents = ctx.get('agents')
    if (!isLiveNonSubagentRoot(agents, agent)) return decision
    syncRegisteredWorkspaceAnchors()
    const syncedOnEntry = await store.syncIfStaleOnDisk({ readOnly: true }).then(() => true, () => false)
    const visibleSeqs = getVisibleSeqs(agent.session)
    const view = store.applySessionPolicyToView(memoryView(ctx, agent.session.id))
    const currentLens: SessionMemoryLens = view.lens ?? 'full'
    const maxRecentBytes = config.maxRecentBytes ?? 4096
    let latestUserText = ''
    const priorUserTexts: string[] = []
    for (let idx = messages.length - 1; idx >= 0; idx -= 1) {
      const message = messages[idx]
      if (message === undefined) continue
      const sourceKind: string = message.source.kind
      let extracted: string | undefined
      if (
        (sourceKind === 'user' || sourceKind === 'avenlo-pet')
        && !('principal' in message.source && message.source.principal !== undefined)
      ) {
        const joined = message.content
          .filter(block => block.type === 'text')
          .map(block => block.text)
          .join('\n')
          .trim()
        if (joined.length > 0 && !joined.startsWith('[avenlo-companion:')) {
          extracted = joined
        }
      } else if (message.source.kind === 'avenlo-voice') {
        const msgId = typeof message.id === 'string' && message.id.length > 0 ? String(message.id) : undefined
        const verified = msgId === undefined
          ? undefined
          : ctx.get('avenloVoicePresence')?.verifiedAsrTextForMessage?.(agent.session.id, msgId)?.trim()
        if (verified !== undefined && verified.length > 0) {
          extracted = verified
        }
      }
      if (extracted === undefined) continue
      if (latestUserText.length === 0) {
        latestUserText = extracted
      } else {
        priorUserTexts.push(extracted.slice(0, 120))
        if (priorUserTexts.length >= 2) break
      }
    }
    const currentWorkspaceKey = view.workspaceId === undefined ? undefined : String(view.workspaceId)
    const rawRootProj = rootCoreProjections.get(agent.session.id)
    const rootProj = rawRootProj !== undefined
      && rawRootProj.replaceGeneration === agent.session.surface.replaceGeneration
      && rawRootProj.workspaceId === currentWorkspaceKey
      && rawRootProj.maxRecentBytes === maxRecentBytes
      ? rawRootProj
      : undefined
    pendingRootDeltaCommits.delete(agent.session.id)
    const MAX_INVALIDATION_DELTA = 8
    const MAX_CORE_UPDATE_DELTA = 6
    let invalidationBlock = ''
    let coreUpdateBlock = ''
    let policyBlock = ''
    if (rootProj !== undefined && rootProj.baselineCommitted && rootProj.announcedLens !== currentLens) {
      rootProj.announcedLens = currentLens
      if (currentLens === 'incognito') {
        policyBlock = '<memory_policy>\n用户已将当前会话切换为「无痕模式」，本会话暂停引用长期记忆，请忽略前文注入的历史记忆。\n</memory_policy>'
      } else if (currentLens === 'workspace') {
        policyBlock = '<memory_policy>\n用户已将当前会话切换为「仅本项目模式」，本会话仅参考当前工作区与本会话记忆，请勿引用跨项目全局记忆。\n</memory_policy>'
      } else {
        policyBlock = '<memory_policy>\n用户已恢复当前会话的完整记忆模式，可正常参考适用范围内的长期记忆。\n</memory_policy>'
      }
    }
    const effectiveDeliveredIds = new Set<MemoryId>(rootProj?.deliveredCoreIds ?? [])
    const effectiveTruncatedIds = new Set<MemoryId>(rootProj?.truncatedCoreIds ?? [])
    const pendingRemovedIds: MemoryId[] = []
    const pendingAddedEntries: {
      readonly id: MemoryId
      readonly snippet: string
      readonly truncated: boolean
    }[] = []
    if (rootProj !== undefined && rootProj.baselineCommitted) {
      const invalidationItems: string[] = []
      for (const id of [...rootProj.deliveredCoreIds]) {
        if (store.get(id, view) !== undefined) continue
        if (invalidationItems.length >= MAX_INVALIDATION_DELTA) break
        pendingRemovedIds.push(id)
        effectiveDeliveredIds.delete(id)
        effectiveTruncatedIds.delete(id)
        const reason = rootProj.invalidatedKinds.get(id)
        const snippet = rootProj.deliveredSnippets.get(id)
        const liveReplacement = store.findActiveReplacement(id, view)
        if (liveReplacement !== undefined) {
          effectiveDeliveredIds.add(liveReplacement.id)
          if (liveReplacement.truncated) effectiveTruncatedIds.add(liveReplacement.id)
          else effectiveTruncatedIds.delete(liveReplacement.id)
          pendingAddedEntries.push({
            id: liveReplacement.id,
            snippet: liveReplacement.snippet,
            truncated: liveReplacement.truncated,
          })
        }
        let verb: string
        if (liveReplacement !== undefined) {
          verb = reason === 'undo' || reason === 'revert'
            ? `已撤回并恢复为：「${liveReplacement.snippet}」`
            : `已更正为：「${liveReplacement.snippet}」`
        } else if (view.mutedIds?.has(id) === true) {
          verb = '本会话已临时忽略'
        } else if (reason === 'undo' || reason === 'revert') {
          verb = '已撤回'
        } else if (reason === 'forget') {
          verb = '已遗忘'
        } else if (store.get(id) !== undefined || store.findActiveReplacement(id) !== undefined) {
          verb = '已移出当前范围'
        } else {
          verb = '已遗忘'
        }
        invalidationItems.push(snippet ? `${id}「${snippet}」(${verb})` : `${id}(${verb})`)
      }
      if (invalidationItems.length > 0) {
        invalidationBlock = `<memory_invalidation>\n以下先前注入 <core_memory> 的条目已被撤销或更正，请勿继续沿用：${invalidationItems.join('；')}\n</memory_invalidation>`
      }
      const newlyAddedCore = store.listActiveCoreCandidates(
        agent.session.id,
        visibleSeqs,
        view,
        maxRecentBytes,
        latestUserText.length > 0 ? { query: latestUserText } : undefined,
      )
        .filter(item => !effectiveDeliveredIds.has(item.id))
        .slice(0, MAX_CORE_UPDATE_DELTA)
      if (newlyAddedCore.length > 0) {
        for (const item of newlyAddedCore) {
          effectiveDeliveredIds.add(item.id)
          if (item.truncated) effectiveTruncatedIds.add(item.id)
          else effectiveTruncatedIds.delete(item.id)
          pendingAddedEntries.push({ id: item.id, snippet: item.text, truncated: item.truncated })
        }
        const lines = newlyAddedCore.map(item => `[${item.category}/${item.scope}] ${item.text}`)
        coreUpdateBlock = `<memory_update>\n以下本会话中途新增或更正的核心记忆已生效（为保护前缀缓存未改写前文 <core_memory>）：${lines.join('；')}\n</memory_update>`
      }
    }
    let recalled = ''
    let studyDue = ''
    if (currentLens !== 'incognito' && latestUserText.length > 0 && !isTrivialPreRecallQuery(latestUserText)) {
      const recallQuery = priorUserTexts.length > 0 && latestUserText.length < 180
        ? `${latestUserText} ${priorUserTexts.reverse().join(' ')}`.slice(0, 400)
        : latestUserText
      const combinedSignal = AbortSignal.any([signal, lifetime.signal])
      const recentRecalled = await extractRecentlyRecalledTexts(agent, messages, combinedSignal)
      const recallDomain = inferRecallQueryDomain(recallQuery)
      const recallLimit = store.getHarnessKnobs(recallDomain).recommendedLimit
      const nonTruncatedDelivered = new Set<MemoryId>()
      for (const id of effectiveDeliveredIds) {
        if (!effectiveTruncatedIds.has(id)) nonTruncatedDelivered.add(id)
      }
      if (view.mutedIds !== undefined) {
        for (const mutedId of view.mutedIds) nonTruncatedDelivered.add(mutedId)
      }
      const excludedIds = nonTruncatedDelivered.size === 0 ? undefined : nonTruncatedDelivered
      const recalledOutcome = await store.renderRecalledContextAsyncDetailed(
        agent.session.id,
        visibleSeqs,
        recallQuery,
        view,
        undefined,
        recallLimit,
        maxRecentBytes,
        combinedSignal,
        recentRecalled.size === 0 ? undefined : recentRecalled,
        excludedIds,
        syncedOnEntry ? { skipSyncProbe: true } : undefined,
      )
      recalled = recalledOutcome.text
      if (recalled.length === 0) {
        lastZeroHitPreRecall.set(agent.session.id, { query: latestUserText, at: Date.now() })
      } else {
        lastZeroHitPreRecall.delete(agent.session.id)
        if (recalledOutcome.ids.length > 0) {
          if (rootProj !== undefined) {
            for (const id of recalledOutcome.ids) rootProj.deliveredRecalledIds.add(id)
          }
          const hitSet = recentSearchHitsBySession.get(agent.session.id) ?? new Set<MemoryId>()
          for (const id of recalledOutcome.ids) hitSet.add(id)
          while (hitSet.size > 32) {
            const oldest = hitSet.values().next()
            if (oldest.done) break
            hitSet.delete(oldest.value)
          }
          recentSearchHitsBySession.set(agent.session.id, hitSet)
          pendingTurnRecalledIdsBySession.set(agent.session.id, recalledOutcome.ids.slice(0, 5))
          while (pendingTurnRecalledIdsBySession.size > 256) {
            const oldest = pendingTurnRecalledIdsBySession.keys().next()
            if (oldest.done) break
            pendingTurnRecalledIdsBySession.delete(oldest.value)
          }
          if (!isAgentInReadOnlyPlanMode(ctx, agent)) {
            const helpfulSet = turnHelpfulCandidates.get(agent.session.id) ?? new Set<MemoryId>()
            for (const id of recalledOutcome.ids) helpfulSet.add(id)
            turnHelpfulCandidates.set(agent.session.id, helpfulSet)
          }
        }
      }
      studyDue = (isStudyMemoryText(latestUserText) || /复习|复测|抽查|学习进度|薄弱|错题|测验|背诵/u.test(latestUserText))
        ? store.renderDueStudyContext(view, 3)
        : ''
    }
    const injectedText = [policyBlock, invalidationBlock, coreUpdateBlock, recalled, studyDue].filter(Boolean).join('\n')
    if (injectedText.length === 0) return decision
    const injectedMessage = createUserMessage({
      content: [{ type: 'text', text: injectedText }],
      source: recalled.length > 0 || studyDue.length > 0
        ? { kind: name, form: 'recall' }
        : { kind: name, form: 'notice', summary: 'root core memory delta' },
    })
    if (rootProj !== undefined && (pendingRemovedIds.length > 0 || pendingAddedEntries.length > 0)) {
      pendingRootDeltaCommits.set(agent.session.id, {
        messageId: injectedMessage.id,
        replaceGeneration: rootProj.replaceGeneration,
        workspaceId: rootProj.workspaceId,
        maxRecentBytes: rootProj.maxRecentBytes,
        removedIds: pendingRemovedIds,
        addedEntries: pendingAddedEntries,
      })
    }
    const skillStartIdx = decision.messages.findIndex((message) => {
      const kind: string = message.source.kind
      return kind === 'skill-invocation'
    })
    const nextMessages = skillStartIdx === -1
      ? [...decision.messages, injectedMessage]
      : [...decision.messages.slice(0, skillStartIdx), injectedMessage, ...decision.messages.slice(skillStartIdx)]
    return {
      ...decision,
      messages: nextMessages,
    }
  })
  const report = (error: unknown) => {
    ctx.logger.warn(`avenlo-memory: 近期写入失败，未重做业务：${error instanceof Error ? error.message : String(error)}`)
  }
  const findLiveRootForSession = (sessionId: SessionId): Agent | undefined => {
    const agents = ctx.get('agents')
    return agents?.roots().find(
      candidate => candidate.session.id === sessionId && isLiveNonSubagentRoot(agents, candidate),
    )
  }
  const stagedPedagogyDraftKeysBySession = new Map<SessionId, Set<string>>()
  const appliedPedagogyEventKeysBySession = new Map<SessionId, Set<string>>()
  const pedagogyAbortBySession = new Map<SessionId, AbortController>()
  const MAX_SESSION_AUTONOMOUS_RECOVERY_DRAFTS = 2
  const autonomousRecoveryDraftsBySession = new Map<SessionId, number>()
  const autonomousRecoveryQueueBySession = new Map<SessionId, Promise<void>>()
  const autonomousRecoveryAbortBySession = new Map<SessionId, AbortController>()
  lifecycle.abortSessionControllers = () => {
    for (const ctrl of pedagogyAbortBySession.values()) {
      ctrl.abort(new Error('memory plugin disposed'))
    }
    pedagogyAbortBySession.clear()
    for (const ctrl of autonomousRecoveryAbortBySession.values()) {
      ctrl.abort(new Error('memory plugin disposed'))
    }
    autonomousRecoveryAbortBySession.clear()
  }
  lifecycle.clearPluginState = () => {
    digestSubscribers.clear()
    pendingShadows.clear()
    liveObservedEvents.clear()
    overflowedObservedSessions.clear()
    sessionRecallTexts.clear()
    hydratedRecallSessions.clear()
    rootCoreProjections.clear()
    pendingRootDeltaCommits.clear()
    lastZeroHitPreRecall.clear()
    recentSearchHitsBySession.clear()
    lastTurnRecalledIdsBySession.clear()
    pendingTurnRecalledIdsBySession.clear()
    turnHelpfulCandidates.clear()
    turnAdoptionSignals.clear()
    taintedSessions.clear()
    causalTracker.clear()
    pendingMutatingToolCalls.clear()
    trustedRelayMsgIds.clear()
    stagedPedagogyDraftKeysBySession.clear()
    appliedPedagogyEventKeysBySession.clear()
    autonomousRecoveryDraftsBySession.clear()
    autonomousRecoveryQueueBySession.clear()
    subagentProjections.clear()
    anchoredWorkspacePaths.clear()
  }
  ctx.on('avenlo/pedagogy-transfer-check', (rawPayload) => {
    if (lifetime.signal.aborted) return
    const parsed = parsePedagogyTransferCheckPayload(rawPayload)
    if (parsed === undefined) return
    const liveRoot = findLiveRootForSession(parsed.sessionId)
    if (liveRoot === undefined) return
    if (isAgentInReadOnlyPlanMode(ctx, liveRoot)) return
    if (taintedSessions.has(parsed.sessionId)) return
    let view: ReturnType<typeof memoryView>
    try {
      view = memoryView(ctx, parsed.sessionId)
    } catch {
      return
    }
    const suppressionKey = computePedagogySuppressionKey(parsed, view)
    const eventDedupeKey = `${suppressionKey}|${parsed.verifiedAt}|${parsed.outcome}`
    const sessionDraftKeys = stagedPedagogyDraftKeysBySession.get(parsed.sessionId) ?? new Set<string>()
    const sessionEventKeys = appliedPedagogyEventKeysBySession.get(parsed.sessionId) ?? new Set<string>()
    if (sessionEventKeys.has(eventDedupeKey)) return
    if (sessionEventKeys.size >= 256) {
      const oldest = sessionEventKeys.values().next().value
      if (oldest !== undefined) sessionEventKeys.delete(oldest)
    }
    sessionEventKeys.add(eventDedupeKey)
    appliedPedagogyEventKeysBySession.set(parsed.sessionId, sessionEventKeys)
    stagedPedagogyDraftKeysBySession.set(parsed.sessionId, sessionDraftKeys)

    let sessionAbort = pedagogyAbortBySession.get(parsed.sessionId)
    if (sessionAbort === undefined || sessionAbort.signal.aborted) {
      sessionAbort = new AbortController()
      pedagogyAbortBySession.set(parsed.sessionId, sessionAbort)
    }
    const guardAbort = sessionAbort
    const combinedSignal = AbortSignal.any([lifetime.signal, guardAbort.signal])
    const guardErrorPrefix = 'memory: pedagogy staging aborted'
    void trackInFlight(store.applyPedagogyTransferCheck(
      parsed,
      view,
      combinedSignal,
      () => {
        if (lifetime.signal.aborted || guardAbort.signal.aborted) {
          throw new Error(`${guardErrorPrefix} (session closed)`)
        }
        const liveRootNow = findLiveRootForSession(parsed.sessionId)
        if (liveRootNow === undefined || isAgentInReadOnlyPlanMode(ctx, liveRootNow) || taintedSessions.has(parsed.sessionId)) {
          throw new Error(`${guardErrorPrefix} (live guard)`)
        }
      },
      { allowDraftStaging: !sessionDraftKeys.has(suppressionKey) },
    ).then((outcome) => {
      if (outcome.staged !== undefined) {
        sessionDraftKeys.add(suppressionKey)
      }
      if (outcome.staged === undefined && outcome.reviewed === undefined) {
        sessionEventKeys.delete(eventDedupeKey)
        return
      }
      if (!lifetime.signal.aborted) refreshDigest()
    }, (error: unknown) => {
      sessionEventKeys.delete(eventDedupeKey)
      const isExpectedAbort = combinedSignal.aborted
        || (error instanceof Error && error.message.startsWith(guardErrorPrefix))
      if (!isExpectedAbort && !lifetime.signal.aborted) report(error)
    }))
  }, { global: true })
  const hasRunningSiblingSubagents = (rootSessionId: SessionId, excludeAgent?: Agent): boolean => {
    const agents = ctx.get('agents')
    for (const [candidate, candidateProj] of subagentProjections.entries()) {
      if (candidate === excludeAgent) continue
      if (candidateProj.rootSessionId !== rootSessionId) continue
      if (agents !== undefined && agents.get(candidate.id) !== candidate) continue
      if (candidate.status !== 'idle') return true
    }
    return false
  }
  const trySettleSubagentProposals = (rootSessionId: SessionId, excludeAgent?: Agent): void => {
    if (lifetime.signal.aborted) return
    if (findLiveRootForSession(rootSessionId) === undefined) return
    if (store.listPendingSubagentProposals(rootSessionId).length === 0) return
    if (hasRunningSiblingSubagents(rootSessionId, excludeAgent)) return
    try {
      const rootView = memoryView(ctx, rootSessionId)
      void trackInFlight(store.settleSubagentProposals(rootSessionId, rootView, lifetime.signal).catch(report))
    } catch {
      // Ignore if root workspace/session is temporarily unavailable or already disposed.
    }
  }
  const isCompanionSilent = (): boolean => {
    const companionSvc: unknown = (ctx as { get(key: string): unknown }).get('avenloCompanion')
    if (typeof companionSvc !== 'object' || companionSvc === null) return false
    const silentFn: unknown = Reflect.get(companionSvc, 'silent')
    return typeof silentFn === 'function' && Reflect.apply(silentFn, companionSvc, []) === true
  }
  const scheduleCompactionConsolidation = (sessionId: SessionId, delayMs = COMPACTION_CONSOLIDATE_DEBOUNCE_MS): void => {
    if (lifetime.signal.aborted || !pendingCompactionConsolidations.has(sessionId)) return
    const existing = compactionTimers.get(sessionId)
    if (existing !== undefined) {
      clearTimeout(existing)
      compactionTimers.delete(sessionId)
    }
    const timer = setTimeout(() => {
      if (compactionTimers.get(sessionId) === timer) compactionTimers.delete(sessionId)
      if (!lifetime.signal.aborted) void trackInFlight(runPendingCompactionConsolidation(sessionId))
    }, delayMs)
    timer.unref()
    compactionTimers.set(sessionId, timer)
  }
  const runPendingCompactionConsolidation = async (sessionId: SessionId): Promise<void> => {
    const state = pendingCompactionConsolidations.get(sessionId)
    if (lifetime.signal.aborted || state === undefined) return
    const liveRoot = findLiveRootForSession(sessionId)
    if (liveRoot === undefined) {
      clearCompactionConsolidation(sessionId)
      return
    }
    if (store.listUnconsolidatedCues(sessionId).length === 0) {
      clearCompactionConsolidation(sessionId)
      return
    }
    const retryOrDrop = (): void => {
      if (lifetime.signal.aborted) return
      const nextAttempts = state.attempts + 1
      if (nextAttempts >= MAX_COMPACTION_CONSOLIDATE_ATTEMPTS) {
        clearCompactionConsolidation(sessionId)
        return
      }
      pendingCompactionConsolidations.set(sessionId, { attempts: nextAttempts })
      scheduleCompactionConsolidation(sessionId, COMPACTION_CONSOLIDATE_RETRY_MS)
    }
    if (liveRoot.status === 'running') {
      // 当前回合仍在运行，保留待巩固标记等待 turn/end 后再防抖触发。
      return
    }
    if (
      liveRoot.inbox.nextTurn.length + liveRoot.inbox.nextStep.length > 0
      || isCompanionSilent()
      || ctx.get('avenloVoicePresence')?.hasActiveCall() === true
    ) {
      retryOrDrop()
      return
    }
    const isLifetimeAborted = (): boolean => lifetime.signal.aborted
    try {
      const result = await trackInFlight(consolidateCues({
        ctx,
        store,
        sessionId,
        trigger: 'compaction',
        signal: lifetime.signal,
        observe,
        recallStrategy: getRecallStrategy(),
        trackBackgroundTask: trackInFlight,
      }))
      if (result.skippedReason === 'agent-busy' || result.skippedReason === 'in-flight') {
        retryOrDrop()
        return
      }
      clearCompactionConsolidation(sessionId)
    } catch (error) {
      clearCompactionConsolidation(sessionId)
      if (!isLifetimeAborted()) report(error)
    }
  }
  ctx.on('session/created', (session) => {
    if (lifetime.signal.aborted) return
    if (ctx.get('sessionQuery') !== undefined) return
    if (!liveObservedEvents.has(session.id) && !overflowedObservedSessions.has(session.id)) {
      liveObservedEvents.set(session.id, [])
    }
  }, { global: true })
  ctx.on('session/disposed', (session) => {
    if (lifetime.signal.aborted) return
    liveObservedEvents.delete(session.id)
    overflowedObservedSessions.delete(session.id)
    pendingShadows.delete(session.id)
    sessionRecallTexts.delete(session.id)
    hydratedRecallSessions.delete(session.id)
    rootCoreProjections.delete(session.id)
    store.clearSessionPolicy(session.id)
    pendingRootDeltaCommits.delete(session.id)
    lastZeroHitPreRecall.delete(session.id)
    recentSearchHitsBySession.delete(session.id)
    lastTurnRecalledIdsBySession.delete(session.id)
    pendingTurnRecalledIdsBySession.delete(session.id)
    turnHelpfulCandidates.delete(session.id)
    turnAdoptionSignals.delete(session.id)
    taintedSessions.delete(session.id)
    stagedPedagogyDraftKeysBySession.delete(session.id)
    appliedPedagogyEventKeysBySession.delete(session.id)
    autonomousRecoveryDraftsBySession.delete(session.id)
    autonomousRecoveryQueueBySession.delete(session.id)
    const pedagogyAbort = pedagogyAbortBySession.get(session.id)
    if (pedagogyAbort !== undefined) {
      pedagogyAbort.abort(new Error('session disposed'))
      pedagogyAbortBySession.delete(session.id)
    }
    const recoveryAbort = autonomousRecoveryAbortBySession.get(session.id)
    if (recoveryAbort !== undefined) {
      recoveryAbort.abort(new Error('session disposed'))
      autonomousRecoveryAbortBySession.delete(session.id)
    }
    clearCompactionConsolidation(session.id)
    causalTracker.clearSession(session.id)
    const callPrefix = `${session.id}:`
    for (const callKey of [...pendingMutatingToolCalls]) {
      if (callKey.startsWith(callPrefix)) pendingMutatingToolCalls.delete(callKey)
    }
  }, { global: true })
  ctx.on('session/event', (session, event) => {
    if (lifetime.signal.aborted) return
    if (ctx.get('sessionQuery') !== undefined) {
      if (liveObservedEvents.size > 0 || overflowedObservedSessions.size > 0) {
        liveObservedEvents.clear()
        overflowedObservedSessions.clear()
      }
    } else if (!overflowedObservedSessions.has(session.id)) {
      const observed = liveObservedEvents.get(session.id)
      if (observed !== undefined) {
        if (observed.length >= MAX_FALLBACK_OBSERVED_EVENTS) {
          overflowedObservedSessions.add(session.id)
          liveObservedEvents.delete(session.id)
        } else {
          observed.push(event)
        }
      } else {
        liveObservedEvents.set(session.id, [event])
      }
    }
    if (event.type === 'compaction/summary') {
      const pending = pendingShadows.get(session.id) ?? new Set<number>()
      for (const seq of event.data.shadowedSeqs) pending.add(seq)
      pendingShadows.set(session.id, pending)
      if (findLiveRootForSession(session.id) !== undefined) {
        void trackInFlight(store.noteCompactionCueSummary(session.id, event.data.shadowedSeqs).catch(report))
        pendingCompactionConsolidations.set(session.id, { attempts: 0 })
      }
    } else if (event.type === 'user/message') {
      const incomingSourceKind: string = event.data.source.kind
      if (incomingSourceKind === 'runtime-context') {
        const proj = rootCoreProjections.get(session.id)
        if (
          proj !== undefined
          && !proj.baselineCommitted
          && (
            proj.frozenCoreText.length === 0
            || event.data.content.some(block => block.type === 'text' && block.text.includes(proj.frozenCoreText))
          )
        ) {
          proj.baselineCommitted = true
        }
      }
      const pendingDelta = pendingRootDeltaCommits.get(session.id)
      if (pendingDelta !== undefined && pendingDelta.messageId === event.data.id) {
        pendingRootDeltaCommits.delete(session.id)
        const proj = rootCoreProjections.get(session.id)
        if (
          proj !== undefined
          && proj.replaceGeneration === pendingDelta.replaceGeneration
          && proj.workspaceId === pendingDelta.workspaceId
          && proj.maxRecentBytes === pendingDelta.maxRecentBytes
        ) {
          for (const removedId of pendingDelta.removedIds) {
            proj.deliveredCoreIds.delete(removedId)
            proj.truncatedCoreIds.delete(removedId)
            proj.deliveredSnippets.delete(removedId)
            proj.invalidatedKinds.delete(removedId)
          }
          for (const added of pendingDelta.addedEntries) {
            proj.deliveredCoreIds.add(added.id)
            if (added.truncated) proj.truncatedCoreIds.add(added.id)
            else proj.truncatedCoreIds.delete(added.id)
            proj.deliveredSnippets.set(added.id, added.snippet.slice(0, 48))
          }
          if (proj.deliveredSnippets.size > 64) {
            for (const key of proj.deliveredSnippets.keys()) {
              if (proj.deliveredSnippets.size <= 64) break
              if (!proj.deliveredCoreIds.has(key)) proj.deliveredSnippets.delete(key)
            }
          }
        }
      }
      if (incomingSourceKind === 'subagent' || incomingSourceKind === 'relay') {
        taintedSessions.add(session.id)
      } else if (incomingSourceKind === 'agent-message') {
        const senderSessionId = 'senderSessionId' in event.data.source && typeof event.data.source.senderSessionId === 'string'
          ? event.data.source.senderSessionId
          : undefined
        const msgId = typeof event.data.id === 'string' && event.data.id.length > 0 ? String(event.data.id) : undefined
        const isCleanRelay = isCleanSameRootAgentMessage(
          ctx.get('agents'),
          session.id,
          senderSessionId,
          taintedSessions,
          trustedRelayMsgIds,
          msgId,
        )
        if (isCleanRelay) {
          if (msgId !== undefined) recordTrustedRelayMessage(msgId)
        } else {
          taintedSessions.add(session.id)
        }
      }
      const recalledFromEvent = extractRecallTexts(event.data)
      if (recalledFromEvent !== undefined) {
        recordRecallCache(session.id, Number(event.seq), recalledFromEvent)
      }
      const liveRoot = findLiveRootForSession(session.id)
      if (liveRoot !== undefined && liveRoot.session.isOwnSeq(event.seq)) {
        let userText: string | undefined
        let ownerInputText: string | undefined
        const eventSourceKind: string = event.data.source.kind
        const msgId = typeof event.data.id === 'string' && event.data.id.length > 0 ? String(event.data.id) : undefined
        if (
          (eventSourceKind === 'user' || eventSourceKind === 'avenlo-pet')
          && !('principal' in event.data.source && event.data.source.principal !== undefined)
        ) {
          const joined = event.data.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim()
          if (!joined.startsWith('[avenlo-companion:')) {
            userText = joined
            if (event.data.source.kind === 'user' && isOwnerSource(event.data.source) && joined.length > 0) {
              ownerInputText = joined
            } else if (eventSourceKind === 'avenlo-pet' && msgId !== undefined) {
              const verifiedPet = ctx.get('avenloPetPresence')?.verifiedPetTextForMessage?.(session.id, msgId)?.trim()
              if (verifiedPet !== undefined && verifiedPet.length > 0 && !verifiedPet.startsWith('[avenlo-companion:')) {
                ownerInputText = verifiedPet
              } else if (ctx.get('avenloPetPresence')?.isVerifiedPetMessage?.(session.id, msgId) === true && joined.length > 0) {
                ownerInputText = joined
              }
            }
          }
        } else if (event.data.source.kind === 'avenlo-voice') {
          if (msgId !== undefined) {
            const verifiedAsr = ctx.get('avenloVoicePresence')?.verifiedAsrTextForMessage?.(session.id, msgId)?.trim()
            userText = verifiedAsr
            if (verifiedAsr !== undefined && verifiedAsr.length > 0) {
              ownerInputText = verifiedAsr
            }
          }
        }
        if (ownerInputText !== undefined && lastTurnRecalledIdsBySession.has(session.id)) {
          const recalledBatch = lastTurnRecalledIdsBySession.get(session.id)
          lastTurnRecalledIdsBySession.delete(session.id)
          if (recalledBatch !== undefined && recalledBatch.length > 0 && isUserCorrectionOrDissatisfaction(ownerInputText)) {
            store.recordRetrievalFeedback(
              { kind: 'correction_after_recall', recordIds: [...recalledBatch] },
              { readOnly: isAgentInReadOnlyPlanMode(ctx, liveRoot) },
            )
          }
        }
        if (userText !== undefined && userText.length > 0) {
          void trackInFlight(store.recordUserCue(session.id, event.seq, userText).then((added) => {
            if (added !== undefined && !lifetime.signal.aborted) refreshDigest()
          }, report))
        }
      }
      const pending = pendingShadows.get(session.id)
      if (pending === undefined) return
      const visible = getVisibleSeqs(session)
      const committed = new Set([...pending].filter(seq => !visible.has(seq)))
      if (committed.size === 0) return
      for (const seq of committed) pending.delete(seq)
      if (pending.size === 0) pendingShadows.delete(session.id)
      void trackInFlight(store.recordShadowed(session.id, committed).catch(report))
    } else if (event.type === 'assistant/message') {
      const turnNum = event.data.turn
      let signal = turnAdoptionSignals.get(session.id)
      if (signal === undefined || signal.turn !== turnNum) {
        signal = { turn: turnNum, assistantParts: [], toolArgParts: [] }
        turnAdoptionSignals.set(session.id, signal)
      }
      for (const blk of event.data.message.content) {
        if (blk.type === 'text' && blk.text.trim().length > 0) signal.assistantParts.push(blk.text)
        else if (blk.type === 'tool-call' && blk.arguments.length > 0 && !signal.toolArgParts.includes(blk.arguments)) {
          signal.toolArgParts.push(blk.arguments)
        }
      }
    } else if (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start' || event.type === 'tool/ptc-dispatch') {
      causalTracker.observeSessionEvent(session.id, event)
      if (MUTATING_WORKSPACE_TOOL_RE.test(event.data.name)) {
        const callKey = event.type === 'tool/call'
          ? `${session.id}:${event.data.callId}`
          : `${session.id}:${event.data.subCallId}`
        if (event.type === 'tool/ptc-dispatch') {
          pendingMutatingToolCalls.delete(callKey)
          invalidateLivenessForSession(session.id)
        } else {
          pendingMutatingToolCalls.add(callKey)
          while (pendingMutatingToolCalls.size > 512) {
            const oldest = pendingMutatingToolCalls.values().next()
            if (oldest.done) break
            pendingMutatingToolCalls.delete(oldest.value)
          }
        }
      } else if (event.type === 'tool/ptc-dispatch' && pendingMutatingToolCalls.delete(`${session.id}:${event.data.subCallId}`)) {
        invalidateLivenessForSession(session.id)
      }
      if (event.type === 'tool/call' && event.data.arguments.length > 0) {
        const turnNum = event.data.turn
        let signal = turnAdoptionSignals.get(session.id)
        if (signal === undefined || signal.turn !== turnNum) {
          signal = { turn: turnNum, assistantParts: [], toolArgParts: [] }
          turnAdoptionSignals.set(session.id, signal)
        }
        if (!signal.toolArgParts.includes(event.data.arguments)) {
          signal.toolArgParts.push(event.data.arguments)
        }
      }
      if (EXTERNAL_TAINT_TOOL_RE.test(event.data.name)) {
        taintedSessions.add(session.id)
      }
      if (event.type !== 'tool/ptc-dispatch') {
        const liveRoot = findLiveRootForSession(session.id)
        if (liveRoot !== undefined && liveRoot.session.isOwnSeq(event.seq)) {
          void trackInFlight(store.recordToolCue(session.id, event.seq, event.data.name, event.data.arguments).catch(report))
        }
      }
    } else if (event.type === 'tool/result') {
      causalTracker.observeSessionEvent(session.id, event)
      if (pendingMutatingToolCalls.delete(`${session.id}:${event.data.message.toolCallId}`)) {
        invalidateLivenessForSession(session.id)
      }
    } else if (event.type === 'turn/start') {
      causalTracker.observeSessionEvent(session.id, event)
      turnAdoptionSignals.set(session.id, { turn: event.data.turn, assistantParts: [], toolArgParts: [] })
      // 用户开启新回合时立即让路，中止后台模型别名索引预热防止与主对话争抢模型流。
      if (modelIndexWarmupCtrl !== undefined && findLiveRootForSession(session.id) !== undefined) {
        modelIndexWarmupCtrl.abort(new Error('preempted by active turn'))
        modelIndexWarmupCtrl = undefined
      }
    } else if (event.type === 'turn/end') {
      const liveRoot = findLiveRootForSession(session.id)
      const turnSignal = turnAdoptionSignals.get(session.id)
      turnAdoptionSignals.delete(session.id)
      if (liveRoot !== undefined) {
        const helpfulIds = turnHelpfulCandidates.get(session.id)
        turnHelpfulCandidates.delete(session.id)
        const candidateIds = helpfulIds === undefined ? [] : [...helpfulIds].slice(0, 8)
        const turnNum = event.data.turn
        const assistantParts = turnSignal !== undefined && turnSignal.turn === turnNum ? turnSignal.assistantParts : []
        const toolArgParts = turnSignal !== undefined && turnSignal.turn === turnNum ? turnSignal.toolArgParts : []
        const assistantJoined = assistantParts.join('\n').trim()
        const isSubstantiveTurn = assistantJoined.length >= 24 || toolArgParts.length > 0
        const candidateRecords = candidateIds
          .map(id => store.get(id))
          .filter((row): row is NonNullable<typeof row> => row !== undefined)
        const readOnly = isAgentInReadOnlyPlanMode(ctx, liveRoot)
        const singleDomain = candidateRecords.length > 0
          && candidateRecords.every(r => r.domain !== undefined && r.domain === candidateRecords[0]?.domain)
          ? candidateRecords[0]?.domain
          : undefined
        const { adoptedIds, unadoptedIds } = candidateRecords.length === 0
          ? { adoptedIds: [] as MemoryId[], unadoptedIds: [] as MemoryId[] }
          : (isSubstantiveTurn
            ? computeAdoptedMemoryIds(assistantJoined, toolArgParts, candidateRecords)
            : { adoptedIds: candidateRecords.map(r => r.id), unadoptedIds: [] as MemoryId[] })
        const injectedIds = candidateRecords.map(r => r.id)
        const pinnedIds = new Set<MemoryId>(injectedIds.filter(id => store.isPinned(id)))
        const hasTurnToolError = causalTracker.getToolCalls(session.id, turnNum).some(call => call.isError)
        const causalDecision = causalTracker.evaluateTurn({
          sessionId: session.id,
          turn: turnNum,
          reasonKind: event.data.reason.kind,
          injectedIds,
          pinnedIds,
          adoptedIds,
          unadoptedIds,
        })
        if (candidateRecords.length > 0) {
          if (causalDecision.kind === 'causal_verified_pass') {
            if (causalDecision.positiveIds.length > 0) {
              store.recordRetrievalFeedback({
                kind: 'causal_verified_pass',
                ...(singleDomain === undefined ? {} : { domain: singleDomain }),
                recordIds: causalDecision.positiveIds.slice(0, 5),
              }, { readOnly })
            }
            if (causalDecision.unadoptedIds.length > 0) {
              store.recordRetrievalFeedback({
                kind: 'hit_unadopted',
                ...(singleDomain === undefined ? {} : { domain: singleDomain }),
                recordIds: causalDecision.unadoptedIds.slice(0, 5),
              }, { readOnly })
            }
          } else if (causalDecision.kind === 'causal_regression') {
            if (causalDecision.penalizedIds.length > 0) {
              store.recordRetrievalFeedback({
                kind: 'causal_regression',
                ...(singleDomain === undefined ? {} : { domain: singleDomain }),
                recordIds: causalDecision.penalizedIds.slice(0, 5),
              }, { readOnly })
            }
          } else if (causalDecision.kind === 'fallback_surface') {
            if (!isSubstantiveTurn) {
              if (!hasTurnToolError && causalDecision.helpfulIds.length > 0) {
                store.recordRetrievalFeedback({
                  kind: 'hit_helpful',
                  ...(singleDomain === undefined ? {} : { domain: singleDomain }),
                  recordIds: injectedIds.slice(0, 5),
                }, { readOnly })
              }
            } else {
              if (causalDecision.helpfulIds.length > 0) {
                store.recordRetrievalFeedback({
                  kind: 'hit_helpful',
                  ...(singleDomain === undefined ? {} : { domain: singleDomain }),
                  recordIds: causalDecision.helpfulIds.slice(0, 5),
                }, { readOnly })
              }
              if (causalDecision.unadoptedIds.length > 0) {
                store.recordRetrievalFeedback({
                  kind: 'hit_unadopted',
                  ...(singleDomain === undefined ? {} : { domain: singleDomain }),
                  recordIds: causalDecision.unadoptedIds.slice(0, 5),
                }, { readOnly })
              }
            }
          }
        }
        void trackInFlight(store.pruneRecent().catch(report))
        const pendingRecalled = pendingTurnRecalledIdsBySession.get(session.id)
        pendingTurnRecalledIdsBySession.delete(session.id)
        if (pendingRecalled !== undefined && pendingRecalled.length > 0) {
          lastTurnRecalledIdsBySession.set(session.id, pendingRecalled)
          while (lastTurnRecalledIdsBySession.size > 256) {
            const oldest = lastTurnRecalledIdsBySession.keys().next()
            if (oldest.done) break
            lastTurnRecalledIdsBySession.delete(oldest.value)
          }
        }
        if (
          event.data.reason.kind === 'completed'
          && !isAgentInReadOnlyPlanMode(ctx, liveRoot)
          && !taintedSessions.has(session.id)
          && (autonomousRecoveryDraftsBySession.get(session.id) ?? 0) < MAX_SESSION_AUTONOMOUS_RECOVERY_DRAFTS
        ) {
          let recoveryView: ReturnType<typeof memoryView> | undefined
          try {
            recoveryView = memoryView(ctx, session.id)
          } catch {
            recoveryView = undefined
          }
          if (recoveryView !== undefined) {
            let sessionAbort = autonomousRecoveryAbortBySession.get(session.id)
            if (sessionAbort === undefined || sessionAbort.signal.aborted) {
              sessionAbort = new AbortController()
              autonomousRecoveryAbortBySession.set(session.id, sessionAbort)
            }
            const guardAbort = sessionAbort
            const combinedSignal = AbortSignal.any([lifetime.signal, guardAbort.signal])
            const guardErrorPrefix = 'memory: autonomous recovery staging aborted'
            const turnEndSeq = event.seq
            const turnNumber = event.data.turn
            const inheritedCount = liveRoot.session.inheritedEventCount
            const targetView = recoveryView
            const prevQueue = autonomousRecoveryQueueBySession.get(session.id) ?? Promise.resolve()
            const nextTask = trackInFlight(prevQueue.then(async () => {
              if (combinedSignal.aborted) return
              if ((autonomousRecoveryDraftsBySession.get(session.id) ?? 0) >= MAX_SESSION_AUTONOMOUS_RECOVERY_DRAFTS) return
              const observation = await observe(session.id, combinedSignal)
              try {
                const ownEvents = observation.events.filter(ev => ev.seq >= inheritedCount)
                const turnStart = ownEvents.find(
                  ev => ev.type === 'turn/start' && ev.data.turn === turnNumber && ev.seq < turnEndSeq,
                )
                const currentTurnUserTexts: string[] = []
                if (turnStart !== undefined) {
                  for (const ev of ownEvents) {
                    if (ev.seq <= turnStart.seq || ev.seq >= turnEndSeq || ev.type !== 'user/message') continue
                    const evKind: string = ev.data.source.kind
                    if (evKind === 'user' || evKind === 'avenlo-pet') {
                      const joined = ev.data.content
                        .filter(block => block.type === 'text')
                        .map(block => block.text)
                        .join('\n')
                        .trim()
                      if (joined.length > 0 && !joined.startsWith('[avenlo-companion:')) {
                        currentTurnUserTexts.push(joined)
                      }
                      if (evKind === 'avenlo-pet' && typeof ev.data.id === 'string' && ev.data.id.length > 0) {
                        const verifiedPet = ctx.get('avenloPetPresence')?.verifiedPetTextForMessage?.(session.id, ev.data.id)?.trim()
                        if (verifiedPet !== undefined && verifiedPet.length > 0) currentTurnUserTexts.push(verifiedPet)
                      }
                    } else if (evKind === 'avenlo-voice' && typeof ev.data.id === 'string' && ev.data.id.length > 0) {
                      const verifiedAsr = ctx.get('avenloVoicePresence')?.verifiedAsrTextForMessage?.(session.id, ev.data.id)?.trim()
                      if (verifiedAsr !== undefined && verifiedAsr.length > 0) currentTurnUserTexts.push(verifiedAsr)
                    }
                  }
                }
                const candidates = experienceCandidates(
                  observation.events,
                  inheritedCount,
                  20,
                  (sid, msgId) => ctx.get('avenloPetPresence')?.isVerifiedPetMessage?.(sid, msgId) === true,
                  session.id,
                ).filter(
                  candidate => candidate.seqs[2] === turnEndSeq
                    && candidate.recoveredFromTools !== undefined
                    && candidate.recoveredFromTools.length > 0,
                )
                for (const candidate of candidates) {
                  const currentCount = autonomousRecoveryDraftsBySession.get(session.id) ?? 0
                  if (currentCount >= MAX_SESSION_AUTONOMOUS_RECOVERY_DRAFTS) break
                  const staged = await store.stageAutonomousRecoveryDraft(
                    { candidate, userTexts: currentTurnUserTexts },
                    targetView,
                    combinedSignal,
                    () => {
                      if (lifetime.signal.aborted || guardAbort.signal.aborted) {
                        throw new Error(`${guardErrorPrefix} (session closed)`)
                      }
                      const liveRootNow = findLiveRootForSession(session.id)
                      if (
                        liveRootNow === undefined
                        || isAgentInReadOnlyPlanMode(ctx, liveRootNow)
                        || taintedSessions.has(session.id)
                      ) {
                        throw new Error(`${guardErrorPrefix} (live guard)`)
                      }
                    },
                  )
                  if (staged === undefined) continue
                  autonomousRecoveryDraftsBySession.set(session.id, currentCount + 1)
                  if (!lifetime.signal.aborted) refreshDigest()
                }
              } finally {
                observation[Symbol.dispose]()
              }
            }).catch((error: unknown) => {
              const message = error instanceof Error ? error.message : String(error)
              const isExpectedSkip = combinedSignal.aborted
                || message.startsWith(guardErrorPrefix)
                || message.includes('拒绝保存密钥')
                || message.includes('用户要求取消或不要记')
                || message.includes('来源记录不完整')
                || message.includes('当前会话不可观察')
              if (!isExpectedSkip && !lifetime.signal.aborted) report(error)
            }))
            autonomousRecoveryQueueBySession.set(session.id, nextTask.then(() => {}, () => {}))
          }
        }
        // 回合结束回到空闲后自动续跑此前被 turn/start 抢占的后台索引与向量补热。
        scheduleVectorWarmup()
        scheduleModelIndexWarmup()
        if (pendingCompactionConsolidations.has(session.id)) {
          pendingCompactionConsolidations.set(session.id, { attempts: 0 })
          scheduleCompactionConsolidation(session.id)
        }
      } else {
        for (const [subAgent, proj] of subagentProjections.entries()) {
          if (subAgent.session.id !== session.id) continue
          trySettleSubagentProposals(proj.rootSessionId, subAgent)
          break
        }
      }
    } else if (event.type === 'compaction/end') {
      pendingShadows.delete(session.id)
      if (pendingCompactionConsolidations.has(session.id)) {
        scheduleCompactionConsolidation(session.id)
      }
    }
  }, { global: true })
  await ctx.inject(['agents', 'tools'], (scope) => {
    const installed = new Map<Agent, () => void>()
    const disposeGuard = typeof scope.tools.guard === 'function'
      ? scope.tools.guard((exec, def) => {
        const caller = exec.agent
        if (caller === undefined) return undefined
        const proj = subagentProjections.get(caller)
        if (proj === undefined) return undefined
        if (proj.revokedByForget.size > 0 && def?.planAccess !== 'read') {
          return 'memory: 主会话已遗忘先前投影的记忆，请等待下一步失效通知同步后再执行写入或外部操作。'
        }
        if (
          proj.inheritedPrivacy
          && def !== undefined
          && (
            EXTERNAL_TAINT_TOOL_RE.test(def.name)
            || SHELL_EXEC_TOOL_RE.test(def.name)
            || CODE_EXEC_EXFIL_TOOL_RE.test(def.name)
          )
        ) {
          return 'memory: 继承父会话上下文的 fork 子代理禁止直接调用外部网络、外发、命令行或脚本执行工具，以防私人记忆泄露。'
        }
        return undefined
      }, { recheckAtDispatch: true, recheckBeforeOutput: true })
      : () => {}
    const install = (agent: Agent) => {
      if (lifetime.signal.aborted) return
      syncRegisteredWorkspaceAnchors()
      if (installed.has(agent)) return
      if (isLiveNonSubagentRoot(scope.agents, agent)) {
        scheduleInitialWarmupOnce()
        const disposeMemory = registerMemoryTools(agent, store, host, lifetime.signal, observe, {
          getRecallStrategy,
          readBailianKey,
          onSearchExecuted: ({ sessionId, hitCount, readOnly, domain, recordIds }) => {
            if (recordIds.length > 0) {
              const proj = rootCoreProjections.get(sessionId)
              if (proj !== undefined) {
                for (const id of recordIds) proj.deliveredRecalledIds.add(id)
              }
            }
            if (readOnly) return
            if (hitCount > 0) {
              const hitSet = recentSearchHitsBySession.get(sessionId) ?? new Set<MemoryId>()
              for (const id of recordIds) hitSet.add(id)
              while (hitSet.size > 32) {
                const oldest = hitSet.values().next()
                if (oldest.done) break
                hitSet.delete(oldest.value)
              }
              recentSearchHitsBySession.set(sessionId, hitSet)
              const missed = lastZeroHitPreRecall.get(sessionId)
              if (missed !== undefined && Date.now() - missed.at <= 120_000) {
                lastZeroHitPreRecall.delete(sessionId)
                store.recordRetrievalFeedback({
                  kind: 'miss_followup_search',
                  ...(domain === undefined ? {} : { domain }),
                  recordIds,
                })
              } else {
                const helpfulSet = turnHelpfulCandidates.get(sessionId) ?? new Set<MemoryId>()
                for (const id of recordIds) helpfulSet.add(id)
                turnHelpfulCandidates.set(sessionId, helpfulSet)
              }
            }
          },
        })
        const disposeExperience = registerExperienceTools(agent, store, host, lifetime.signal, observe)
        installed.set(agent, () => { disposeExperience(); disposeMemory() })
        return
      }
      const rootSessionId = resolveRootSessionId(scope.agents, agent)
      if (rootSessionId !== undefined) {
        const disposePropose = registerSubagentMemoryProposeTool(
          agent,
          rootSessionId,
          store,
          lifetime.signal,
          taintedSessions,
          trustedRelayMsgIds,
        )
        const seededProjectedIds = new Set<MemoryId>()
        let inheritedPrivacy = false
        if (agent.session.inheritedEventCount > 0) {
          try {
            const rootView = memoryView(ctx, rootSessionId)
            const rootApproved = store.listApproved(rootView)
            const rootProj = rootCoreProjections.get(rootSessionId)
            const relevantRows = rootProj?.baselineCommitted === true && !rootProj.hasUntrackedHistoryRecall
              ? rootApproved.filter(row => rootProj.deliveredCoreIds.has(row.id) || rootProj.deliveredRecalledIds.has(row.id))
              : rootApproved
            for (const row of relevantRows) {
              seededProjectedIds.add(row.id)
              if ((row.domain ?? 'daily') === 'daily' || needsSensitiveConfirmation(row.text, row.source.detail)) {
                inheritedPrivacy = true
              }
            }
          } catch {
            // 无法解析父会话视图时按 Fail-Closed 保护，禁止 fork 子代理外发。
            inheritedPrivacy = true
          }
        }
        subagentProjections.set(agent, {
          rootSessionId,
          snapshotInjected: false,
          projectedIds: seededProjectedIds,
          invalidatedIds: new Set(),
          revokedByForget: new Set(),
          inheritedPrivacy,
        })
        installed.set(agent, () => {
          disposePropose()
          subagentProjections.delete(agent)
          trySettleSubagentProposals(rootSessionId)
        })
      }
    }
    for (const agent of scope.agents.list()) install(agent)
    scope.on('agent/created', ({ agent }) => { install(agent) })
    scope.on('agent/status', ({ agent, status }) => {
      if (status !== 'idle') return
      const proj = subagentProjections.get(agent)
      if (proj !== undefined) {
        trySettleSubagentProposals(proj.rootSessionId, agent)
      }
    })
    scope.on('agent/disposed', ({ agent }) => { installed.get(agent)?.(); installed.delete(agent) })
    scope.effect(() => () => {
      disposeGuard()
      for (const dispose of installed.values()) dispose()
      installed.clear()
      subagentProjections.clear()
    })
  })
  // 注册在 apply() 末尾：Cordis 卸载按 LIFO 逆序执行，因此本 effect 最先执行，保证按
  // ① abort lifetime/timers -> ② 排空 inFlightTasks -> ③ flush/idle -> ④ store.close() 严格收口。
  ctx.effect(() => () => runOrderedTeardown())
}
