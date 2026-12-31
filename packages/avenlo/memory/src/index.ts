/** Avenlo 进程级记忆拥有者；近期只走唯一的官方 required context。 */
import type { Context, Fiber } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-auxiliary-model'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-tool-registry-ptc/types'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-compaction'
import type {} from '@deepseek-ai/dsh-user-questions'
import type {} from '@deepseek-ai/dsh-session-query'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { MemoryHost } from './approval.ts'
import {
  bindBudgetLedgerOwner, DEFAULT_BACKGROUND_TOKEN_BUDGET, getOrCreateStoreBudgetLedger, refundBackgroundExtraCall,
  reserveBackgroundExtraCall,
} from './budget-ledger.ts'
import { AvenloCoreDbService, openCoreDb } from './core-db.ts'
import { isPetEphemeralSession } from './cues.ts'
import {
  createMemoryEmbeddingResolver, readMemoryBailianKey, readRemoteEmbeddingKey, validateMemoryEmbeddingOptions,
} from './embedding.ts'
import { bindMemoryAuxiliarySlot } from './ephemeral-llm-call.ts'
import type { PendingRootDelta, RootCoreProjection } from './index-prestep-helpers.ts'
import { registerMemoryPreStepHook } from './index-prestep-hook.ts'
import {
  createPetDigestManager, createSessionObserver, createVisibleSeqsReader, createWarmupScheduler,
  readLaunchEnv, registerMemoryServicesAndPrompt, resolveWorkspaceMainDirectory, syncRegisteredWorkspaceAnchors,
  type SubagentProjection, type TurnAdoptionSignal,
} from './index-services.ts'
import { registerMemoryTurnLifecycle } from './index-turn-lifecycle.ts'
import { pickDefined, touchLruMap, touchLruSet } from './internal-helpers.ts'
import { LocalOnnxEmbeddingClient } from './local-onnx-embedding.ts'
import { attachMemoryDomainSync, type MemoryDomainChangeKind } from './owner-global-recall.ts'
import { MemoryUiRemote } from './remote.ts'
import { registerMemoryActivityProjection } from './session-activity-projection.ts'
import { MemoryStore } from './store.ts'
import { isLiveNonSubagentRoot, listLiveRootAgents } from './subagent-bridge.ts'
import {
  MEMORY_BAILIAN_MODELS, MEMORY_BAILIAN_REGIONS, MEMORY_EMBEDDING_MODES, MEMORY_RECALL_STRATEGIES,
  type MemoryBailianEmbeddingSettings, type MemoryConsolidateService, type MemoryDigestService, type MemoryEmbeddingMode,
  type MemoryId, type MemoryLimits, type MemoryLocalEmbeddingSettings, type MemoryRecallStrategy,
  type MemoryRemoteEmbeddingSettings, type MemoryScope,
} from './types.ts'
import { memoryView } from './workspace.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Per-turn local BM25 `<recalled_memory>` context injected by `avenlo-memory` without mutating `runtime-context`. */
    'avenlo-memory': { kind: 'avenlo-memory' } & ContextFormed
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    avenloMemoryContext: {
      renderForSession(sessionId: string): string
      hasLiveMemory(memoryId: string): boolean
      isTombstoned?(text: string, scope?: MemoryScope, options?: { readonly sessionId?: string; readonly workspaceId?: string }): boolean
      classifyMemoryIds(ids: readonly string[]): {
        readonly liveIds: ReadonlySet<string>
        readonly missingIds: ReadonlySet<string>
      }
    }
    avenloMemoryDigest: MemoryDigestService
    avenloMemoryConsolidate: MemoryConsolidateService
  }
  interface Events {
    /**
     * A memory correction, removal or rollback was committed. Listeners can invalidate stale views.
     * @mode emit
     * @param detail - Operation and affected memory IDs when available.
     */
    'avenlo/memory-changed'(detail: {
      readonly kind: 'forget' | 'correct' | 'undo' | 'revert'
      readonly affectedIds?: readonly string[]
    }): void
    /**
     * A memory write, approval or preference change was committed.
     * @mode emit
     * @param detail - Kind of update that prompted the refresh.
     */
    'avenlo/memory-updated'(detail: { readonly kind: 'remember' | 'approve' | 'preference' }): void
    /**
     * The loader updated volatile configuration. Listeners can refresh dependent settings.
     * @mode emit
     * @param paths - Paths of changed configuration entries.
     */
    'loader/volatile-update'(paths: readonly (readonly string[])[]): void
  }
}

export type {
  MemoryAttentionItem, MemoryBailianEmbeddingSettings, MemoryBailianModel, MemoryBailianRegion, MemoryCategory,
  MemoryCodeDriftedItem, MemoryConsolidateResult, MemoryConsolidateService, MemoryConsolidateTrigger,
  MemoryContradictionPair, MemoryCue, MemoryCueKind, MemoryCueStatus, MemoryDigestService, MemoryDreamHygieneResult,
  MemoryDuplicateCluster, MemoryEmbeddingConfig, MemoryEmbeddingMode, MemoryFlakyProcedureItem, MemoryHealthGrade,
  MemoryHealthReport, MemoryId, MemoryLimits, MemoryLocalEmbeddingSettings, MemoryPetDigestItem, MemoryPetDigestOptions,
  MemoryRecallOutcome, MemoryRecallStrategy, MemoryRemoteEmbeddingSettings, MemoryRevertResult, MemoryRotCandidate,
  MemorySource, MemoryTopicBucketSummary, ProceduralSkillSpec, RecentNoteInput, RecentWriter,
  SessionMemoryPolicy, StudyEscapeHatchInput, StudyEscapeHatchResult, StudySourceRef, StudyTopicSummary,
  StudyWorkbenchItem, StudyWorkbenchOverview,
} from './types.ts'
export {
  DEFAULT_STUDY_AUX_BUDGET_WINDOW_PREFIX, DEFAULT_STUDY_AUX_CALL_LIMIT, DEFAULT_STUDY_AUX_CALLS_WINDOW_PREFIX,
  DEFAULT_STUDY_AUX_TOKEN_BUDGET, refundStudyAuxBudget, reserveStudyAuxBudget,
  resolveDailyStudyCallsBudgetWindow, resolveDailyStudyTokenBudgetWindow,
  type StudyAuxBudgetOptions, type StudySubBudgetReserveResult,
} from './study-budget.ts'
export type { AvenloCoreDomain, AvenloCoreDomainEvent, AvenloCoreDomainListener, CoreDbPoolStats } from './core-db.ts'
export type { VectorCacheLike } from './runtime-db.ts'
export type {
  CausalToolRecord, MemoHarnessKnobs, MemoHarnessState, MemoHarnessStats, RetrievalFeedbackEvent,
  RetrievalFeedbackKind, TurnCausalDecision, TurnCausalInput,
} from './retrieval-harness.ts'
export type {
  CodeLivenessStatus, ExtractAnchoredWorkspacePathsInput, MemoryCodeLivenessCheckerOptions, SafeRelativePathResult,
  WorkspaceMetadataPathsInput,
} from './code-grounding.ts'
export type {
  ActiveSlotProfile, CanonicalTechSlot, ResolveActiveSlotProfileParams, SlotExtractionOptions, SlotFirewallDecision,
  SlotValueSet,
} from './slot-firewall.ts'
export type { WeightedToken } from './bm25.ts'
export type { MemoryLiveEmbeddingOptions, ResolvedMemoryEmbedding } from './embedding.ts'
export {
  buildCleanOnnxSubprocessEnv, LOCAL_ONNX_BATCH_LIMIT, LOCAL_ONNX_DEFAULT_IDLE_MS, LOCAL_ONNX_DEFAULT_TIMEOUT_MS,
  LOCAL_ONNX_FINGERPRINT, LOCAL_ONNX_MODEL_FILENAME, LOCAL_ONNX_MODEL_ID, LOCAL_ONNX_VOCAB_FILENAME,
  LocalOnnxEmbeddingClient, resolveLocalOnnxEmbeddingPaths,
} from './local-onnx-embedding.ts'
export type {
  LocalOnnxEmbeddingClientOptions, LocalOnnxEmbeddingPaths, LocalOnnxEmbeddingService, LocalOnnxEmbedResult,
} from './local-onnx-embedding.ts'
export { DEFAULT_WORDPIECE_MAX_LENGTH, WordPieceTokenizer } from './wordpiece-tokenizer.ts'
export type { WordPieceTokenized, WordPieceTokenizerOptions } from './wordpiece-tokenizer.ts'
export { MemoryUiRemote } from './remote.ts'
export type { BipartitePprTemporalFilter, RuntimeDbPoolStats } from './runtime-db.ts'
export type { BM25CacheStats } from './store-recall.ts'
export type { AutonomousRecoveryDraftInput, ExperienceCandidate, PlannedAutonomousRecoveryDraft } from './experience.ts'
export type { CompartmentEvaluationResult, EvaluateCompartmentParams, TurnCompartment } from './confirmation-policy.ts'
export type { InspectMemoryHealthParams } from './memory-health.ts'
export type { BiTemporalQuery, EpisodicEventInput, EpisodicEventKind, EpisodicEventRecord, EpisodicQueryOptions } from './episodic-timeline.ts'
export type { SurpriseReason, SurpriseScoreOptions, SurpriseScoreResult } from './surprise-fade.ts'
export type { EpistemicRecallEvaluation, EpistemicRecallStatus, MemoryTombstoneEntry } from './tombstone-abstention.ts'
export type { AssociativeRecallHit, ConsolidatedSemanticDraft } from './associative-consolidation.ts'
export type { ConflictArbitrationResult, MemoryValueCandidateInput } from './memory-governance.ts'
export type { ConsolidationGatePlan } from './memory-governance-ops.ts'
export type {
  CreateProspectiveTriggerInput, DetectedProspectiveIntent, ProspectiveCadence, ProspectiveMatchContext,
  ProspectiveStatus, ProspectiveTrigger, ProspectiveTriggerMatch, ProspectiveTriggerType,
} from './prospective-memory.ts'
export type { PreStepV3Enrichment } from './v3-companion.ts'
export { WriteGateStaleError } from './write-gate.ts'
export type { DreamHygieneDraftSink, RunDreamHygieneStagingParams } from './dream-hygiene.ts'

const embeddingScopeFields = {
  authorizeGlobal: z.boolean().default(false),
  authorizeSession: z.boolean().default(false),
  workspaceIds: z.array(z.string().pattern(/\S/u).required()).default([]),
}
const embeddingModeSchema = z.union([...MEMORY_EMBEDDING_MODES]).default('builtin-local').volatile()
const localEmbeddingSchema = z.object({
  endpoint: z.string(), model: z.string().pattern(/\S/u), dimensions: z.number().step(1).min(1).max(8192),
}).extra('default', undefined).volatile()
const bailianEmbeddingSchema = z.object({
  region: z.union([...MEMORY_BAILIAN_REGIONS]).default('beijing'),
  model: z.union([...MEMORY_BAILIAN_MODELS]).default('text-embedding-v4'),
  ...embeddingScopeFields,
}).extra('default', undefined).volatile()
const remoteEmbeddingSchema = z.object({
  endpoint: z.string(), model: z.string().pattern(/\S/u), apiKeyEnv: z.string(), apiKey: z.string().role('secret'),
  dimensions: z.number().step(1).min(1).max(8192),
  ...embeddingScopeFields,
}).extra('default', undefined).volatile()
const recallStrategySchema = z.union([...MEMORY_RECALL_STRATEGIES]).default('model-first').volatile()

/** Avenlo 记忆插件部署配置：支持下调近期投影硬顶，以及热切换的本地/百炼/通用远端混合检索与模型优先召回策略。 */
export interface Config extends MemoryLimits {
  /** 记忆检索模式（缺省优先 `'builtin-local'`，不可用时透明降级为 `'lexical'`；支持运行期热切换）。 */
  readonly embeddingMode?: ReturnType<typeof embeddingModeSchema> | MemoryEmbeddingMode
  /** 本机环回嵌入配置（仅限 `127.0.0.1` / `localhost` / `[::1]`，禁内嵌凭据）。 */
  readonly localEmbedding?: ReturnType<typeof localEmbeddingSchema> | Partial<MemoryLocalEmbeddingSettings>
  /** 阿里云百炼云端嵌入配置及三域显式授权范围。 */
  readonly bailianEmbedding?: ReturnType<typeof bailianEmbeddingSchema> | Partial<MemoryBailianEmbeddingSettings>
  /** 通用 OpenAI 兼容远端嵌入配置及三域显式授权范围。 */
  readonly remoteEmbedding?: ReturnType<typeof remoteEmbeddingSchema> | Partial<MemoryRemoteEmbeddingSettings>
  /** 模型优先召回策略（`model-first` / `embedding-only` / `lexical`；缺省 `'model-first'`，与设置页及 web-app bundle 一致）。 */
  readonly recallStrategy?: ReturnType<typeof recallStrategySchema> | MemoryRecallStrategy
}
/** Avenlo 记忆插件配置 Schema。 */
export const Config = z.object({
  maxRecentItems: z.number().step(1).min(1).max(8).default(8),
  maxRecentBytes: z.number().step(1).min(64).max(4096).default(4096),
  embedding: z.object({
    baseUrl: z.string(), model: z.string(), apiKey: z.string().role('secret'), dimensions: z.number().step(1).min(1).max(8192),
  }),
  embeddingMode: embeddingModeSchema,
  localEmbedding: localEmbeddingSchema,
  bailianEmbedding: bailianEmbeddingSchema,
  remoteEmbedding: remoteEmbeddingSchema,
  recallStrategy: recallStrategySchema,
})
export const name = 'avenlo-memory'
export const inject = ['systemPrompt']

const DEFAULT_AUX_CALL_RESERVE_TOKENS = 1_024

interface VolatileValueGetter {
  get(): unknown
}
function isVolatileValueGetter(value: unknown): value is VolatileValueGetter {
  return typeof value === 'object' && value !== null && 'get' in value && typeof value.get === 'function'
}
function resolveRecallStrategy(config: Config): MemoryRecallStrategy {
  const raw: unknown = config.recallStrategy
  const value: unknown = isVolatileValueGetter(raw) ? raw.get() : raw
  return value === 'model-first' || value === 'embedding-only' || value === 'lexical' ? value : 'model-first'
}

/**
 * 在本 Host fiber 打开唯一存储和 provider；Agent 生命周期登记长期记忆与经历工具。
 * @param ctx - 插件运行时 Cordis 上下文。
 * @param config - 近期硬顶与热切换向量检索配置。
 */
export async function apply(ctx: Context, config: Config = {}): Promise<void> {
  bindMemoryAuxiliarySlot(ctx)
  const lifetime = new AbortController()
  let deferredAnchorTimer: ReturnType<typeof setTimeout> | undefined
  const inFlightTasks = new Set<Promise<unknown>>()
  const trackInFlight = <T>(task: Promise<T>): Promise<T> => {
    const tracked = task.then(() => { inFlightTasks.delete(tracked) }, () => { inFlightTasks.delete(tracked) })
    inFlightTasks.add(tracked)
    return task
  }
  const lifecycle: {
    coreDb?: AvenloCoreDbService
    store?: MemoryStore
    localOnnx?: LocalOnnxEmbeddingClient
    disposeWarmups?: () => void
    abortSessionControllers?: () => void
    clearPluginState?: () => void
  } = {}

  let teardownPromise: Promise<void> | undefined
  const runOrderedTeardown = (): Promise<void> => {
    if (teardownPromise !== undefined) return teardownPromise
    teardownPromise = (async () => {
      // ① abort lifetime/timers -> ② 排空 inFlightTasks -> ③ 刷盘与队列空闲 -> ④ close Store、ONNX worker 与 RuntimeDb
      if (deferredAnchorTimer !== undefined) { clearTimeout(deferredAnchorTimer); deferredAnchorTimer = undefined }
      lifecycle.disposeWarmups?.()
      lifecycle.abortSessionControllers?.()
      lifetime.abort(new Error('avenlo-memory disposed'))
      while (inFlightTasks.size > 0) await Promise.allSettled([...inFlightTasks])
      lifecycle.clearPluginState?.()
      if (lifecycle.store !== undefined) {
        await lifecycle.store.flushPendingMaintenance().catch((error: unknown) => {
          ctx.logger.warn('avenlo-memory: flushPendingMaintenance failed on dispose: %s', error)
        })
        await lifecycle.store.flushDirtyUsageStats().catch((error: unknown) => {
          ctx.logger.warn('avenlo-memory: flushDirtyUsageStats failed on dispose: %s', error)
        })
        await lifecycle.store.idle()
        lifecycle.store.close()
      }
      await lifecycle.localOnnx?.dispose()
      lifecycle.coreDb?.close()
    })()
    return teardownPromise
  }
  ctx.effect(() => () => runOrderedTeardown())

  const localOnnx = new LocalOnnxEmbeddingClient()
  lifecycle.localOnnx = localOnnx
  const readBailianKey = () => readMemoryBailianKey(ctx.get('credentials'), process.env, n => readLaunchEnv(ctx, n))
  const getRecallStrategy = () => resolveRecallStrategy(config)
  const resolveEmbedding = createMemoryEmbeddingResolver(config, {
    isWorkspaceRegistered: wsId => ctx.get('workspaceRegistry')?.get(WorkspaceId(wsId)) !== undefined,
    readBailianKey,
    readRemoteKey: settings => readRemoteEmbeddingKey(settings, ctx.get('credentials'), process.env, n => readLaunchEnv(ctx, n)),
    localOnnx,
  })

  const subagentProjections = new Map<Agent, SubagentProjection>()
  const rootCoreProjections = new Map<SessionId, RootCoreProjection>()
  const pendingRootDeltaCommits = new Map<SessionId, PendingRootDelta>()
  const lastZeroHitPreRecall = new Map<SessionId, { readonly query: string; readonly at: number }>()
  const recentSearchHitsBySession = new Map<SessionId, Set<MemoryId>>()
  const lastTurnRecalledIdsBySession = new Map<SessionId, readonly MemoryId[]>()
  const pendingTurnRecalledIdsBySession = new Map<SessionId, readonly MemoryId[]>()
  const turnHelpfulCandidates = new Map<SessionId, Set<MemoryId>>()
  const turnAdoptionSignals = new Map<SessionId, TurnAdoptionSignal>()
  const taintedSessions = new Set<string>()
  const trustedRelayMsgIds = new Set<string>()
  const anchoredWorkspacePaths = new Map<string, string>()
  const liveObservedEvents = new Map<SessionId, SessionEvent[]>()
  const overflowedObservedSessions = new Set<SessionId>()
  const sessionRecallTexts = new Map<SessionId, Map<number, readonly string[]>>()
  const hydratedRecallSessions = new Set<SessionId>()

  const recordSessionSearchHits = (sessionId: SessionId, ids: readonly MemoryId[]): void => {
    const hitSet = recentSearchHitsBySession.get(sessionId) ?? new Set<MemoryId>()
    for (const id of ids) touchLruSet(hitSet, id, 32)
    recentSearchHitsBySession.set(sessionId, hitSet)
  }
  const addHelpfulCandidates = (sessionId: SessionId, ids: readonly MemoryId[]): void => {
    const helpfulSet = turnHelpfulCandidates.get(sessionId) ?? new Set<MemoryId>()
    for (const id of ids) helpfulSet.add(id)
    turnHelpfulCandidates.set(sessionId, helpfulSet)
  }
  const recordRecallCache = (sessionId: SessionId, seq: number, texts: readonly string[]): void => {
    const bySeq = sessionRecallTexts.get(sessionId) ?? new Map<number, readonly string[]>()
    sessionRecallTexts.set(sessionId, bySeq)
    touchLruMap(bySeq, seq, texts, 64)
  }

  const digestManager = createPetDigestManager({ ctx, getStore: () => store, lifetimeSignal: lifetime.signal })
  const warmups = createWarmupScheduler({
    ctx, getStore: () => store, lifetimeSignal: lifetime.signal, getRecallStrategy, trackInFlight,
  })
  lifecycle.disposeWarmups = () => { warmups.dispose() }

  const coreDbPath = dshHomePath('avenlo', 'avenlo-core.sqlite')
  const coreDb = openCoreDb(coreDbPath)
  lifecycle.coreDb = coreDb

  const handleMemoryChanged = (detail: { readonly kind: MemoryDomainChangeKind; readonly affectedIds?: readonly MemoryId[] }) => {
    if (lifetime.signal.aborted) return
    const affectedSet = new Set<MemoryId>(detail.affectedIds ?? [])
    for (const proj of subagentProjections.values()) {
      for (const id of proj.projectedIds) {
        if (!affectedSet.has(id) && store.get(id) !== undefined) continue
        proj.projectedIds.delete(id)
        proj.invalidatedIds.add(id)
        if (detail.kind === 'forget') proj.revokedByForget.add(id)
      }
    }
    for (const rootProj of rootCoreProjections.values()) {
      for (const id of rootProj.deliveredCoreIds) {
        if (!affectedSet.has(id) && store.get(id) !== undefined) continue
        const isUndoRestore = (detail.kind === 'undo' || detail.kind === 'revert') && store.findActiveReplacement(id) !== undefined
        if (affectedSet.has(id) || isUndoRestore || !rootProj.invalidatedKinds.has(id)) {
          rootProj.invalidatedKinds.set(id, detail.kind)
        }
      }
    }
    if (affectedSet.size > 0 && (detail.kind === 'correct' || detail.kind === 'forget')) {
      const matchedRecalled = new Set<MemoryId>()
      for (const hitSet of recentSearchHitsBySession.values()) {
        for (const id of affectedSet) if (hitSet.delete(id)) matchedRecalled.add(id)
      }
      for (const helpfulSet of turnHelpfulCandidates.values()) {
        for (const id of affectedSet) helpfulSet.delete(id)
      }
      if (matchedRecalled.size > 0) {
        const feedbackKind = detail.kind === 'forget' ? 'noise_dismissed' : 'correction_after_recall'
        store.recordRetrievalFeedback({ kind: feedbackKind, recordIds: [...matchedRecalled] })
      }
    }
    digestManager.refreshDigest()
    if (detail.kind === 'correct') warmups.scheduleModelIndexWarmup()
    ctx.emit('avenlo/memory-changed', detail)
  }

  const handleMemoryUpdated = (detail: { readonly kind: 'remember' | 'approve' | 'preference' }) => {
    if (lifetime.signal.aborted) return
    digestManager.refreshDigest()
    if (detail.kind === 'remember' || detail.kind === 'approve') {
      warmups.scheduleVectorWarmup()
      warmups.scheduleModelIndexWarmup()
    }
    ctx.emit('avenlo/memory-updated', detail)
  }

  const store = await MemoryStore.open(
    coreDbPath, config,
    (sessionId) => {
      lifetime.signal.throwIfAborted()
      const agents = ctx.get('agents')
      if (isPetEphemeralSession(sessionId)) {
        if (!listLiveRootAgents(agents).some(c => isLiveNonSubagentRoot(agents, c))) {
          throw new Error('memory: 操作所属根会话已不在当前运行中。')
        }
        return { sessionId }
      }
      if (!isLiveNonSubagentRoot(agents, agents?.list().find(a => a.session.id === sessionId))) {
        throw new Error('memory: 操作所属根会话已不在当前运行中。')
      }
      return memoryView(ctx, sessionId)
    },
    handleMemoryChanged, handleMemoryUpdated, resolveEmbedding,
    () => { if (!lifetime.signal.aborted) digestManager.refreshDigest() },
    { coreDb, cardsExportDir: dshHomePath('avenlo', 'memory') },
  ).catch((error: unknown) => { ctx.logger.error('avenlo-memory: startup failed (%s): %s', coreDbPath, error); throw error })
  lifecycle.store = store
  ctx.provide('avenloCoreDb', coreDb)
  ctx.provide('avenloLocalEmbedding', localOnnx)

  const unsubDigestRevisions = store.subscribeRevisions(() => { if (!lifetime.signal.aborted) digestManager.refreshDigest() })
  lifetime.signal.addEventListener('abort', unsubDigestRevisions, { once: true })
  attachMemoryDomainSync({
    coreDb, store, signal: lifetime.signal, instanceId: store.instanceId,
    onSynced: digestManager.refreshDigest, onMemoryChanged: handleMemoryChanged, onMemoryUpdated: handleMemoryUpdated,
  })
  lifetime.signal.throwIfAborted()
  store.setRecallStrategyResolver(getRecallStrategy)
  store.setDebugLogger((message, ...args) => { ctx.logger.debug(message, ...args) })
  store.setWorkspaceRootResolver((wsId) => {
    const registry = ctx.get('workspaceRegistry')
    const ws = registry === undefined ? undefined : (
      typeof registry.get === 'function'
        ? registry.get(wsId)
        : (typeof registry.list === 'function' ? registry.list().find(item => item.id === wsId) : undefined)
    )
    return ws === undefined ? undefined : resolveWorkspaceMainDirectory(ctx, registry, ws)
  })

  const syncWorkspaceAnchors = (): void => {
    syncRegisteredWorkspaceAnchors({ ctx, store, lifetimeSignal: lifetime.signal, anchoredWorkspacePaths, trackInFlight })
  }
  syncWorkspaceAnchors()
  deferredAnchorTimer = setTimeout(() => {
    deferredAnchorTimer = undefined
    if (!lifetime.signal.aborted) syncWorkspaceAnchors()
  }, 0)
  deferredAnchorTimer.unref()

  const handleConfigRefresh = (): void => {
    store.notifyConfigChanged()
    warmups.scheduleVectorWarmup()
    warmups.scheduleModelIndexWarmup()
  }
  ctx.on('internal/config', function (this: Fiber, _raw, next) {
    const raw: unknown = next()
    if (this === ctx.fiber && !lifetime.signal.aborted) {
      validateMemoryEmbeddingOptions(Config(raw as Parameters<typeof Config>[0]))
      handleConfigRefresh()
    }
    return raw
  })
  ctx.on('loader/volatile-update', () => { if (!lifetime.signal.aborted) handleConfigRefresh() })
  lifetime.signal.throwIfAborted()

  const host = new MemoryHost(store, (request) => {
    const questions = ctx.get('userQuestions')
    if (questions === undefined) throw new Error('NO_PROVIDER: 当前运行组合没有用户问答提供方，草稿保持未批准。')
    return questions.ask(request)
  })
  bindBudgetLedgerOwner(ctx, getOrCreateStoreBudgetLedger(coreDbPath))
  ctx.inject(['auxiliaryModel'], (child) => {
    child.effect(() => child.auxiliaryModel.registerBudgetHook((request) => {
      const estimatedCost = request.estimatedTokens !== undefined
        && Number.isFinite(request.estimatedTokens)
        && request.estimatedTokens > 0
        ? Math.ceil(request.estimatedTokens)
        : DEFAULT_AUX_CALL_RESERVE_TOKENS
      const reservation = reserveBackgroundExtraCall({
        storeDirectory: coreDbPath,
        estimatedCost,
        defaultGrant: DEFAULT_BACKGROUND_TOKEN_BUDGET,
        ...pickDefined({ creditId: request.creditId }),
      })
      if (!reservation.allowed) {
        return {
          allowed: false,
          reason: reservation.reason
            ?? `Auxiliary model daily budget exhausted (${reservation.window}: ${String(reservation.used)}/${String(reservation.granted)})`,
        }
      }
      if (reservation.deduplicated) return { allowed: true }
      let released = false
      const releaseCreditId = request.creditId === undefined ? undefined : `release:${request.creditId}`
      return {
        allowed: true,
        release: () => {
          if (released) return
          released = true
          refundBackgroundExtraCall({
            storeDirectory: coreDbPath,
            window: reservation.window,
            amount: estimatedCost,
            ...pickDefined({ creditId: releaseCreditId }),
          })
        },
      }
    }))
  })
  const getVisibleSeqs = createVisibleSeqsReader()
  const observe = createSessionObserver({ ctx, lifetimeSignal: lifetime.signal, liveObservedEvents, overflowedObservedSessions })
  const maxRecentBytes = config.maxRecentBytes ?? 4096

  registerMemoryServicesAndPrompt({
    ctx, store, pluginName: name, lifetimeSignal: lifetime.signal, maxRecentBytes, getVisibleSeqs, observe,
    getRecallStrategy, trackInFlight, digestManager, syncWorkspaceAnchors, rootCoreProjections, pendingRootDeltaCommits,
  })
  new MemoryUiRemote(ctx, store, host, lifetime.signal, observe, getRecallStrategy, trackInFlight)
  registerMemoryActivityProjection(ctx)

  registerMemoryPreStepHook({
    ctx, store, pluginName: name, lifetimeSignal: lifetime.signal, maxRecentBytes, getVisibleSeqs, getRecallStrategy,
    syncWorkspaceAnchors, subagentProjections, rootCoreProjections, pendingRootDeltaCommits, lastZeroHitPreRecall,
    pendingTurnRecalledIdsBySession, turnAdoptionSignals, sessionRecallTexts, hydratedRecallSessions,
    recordRecallCache, recordSessionSearchHits, addHelpfulCandidates, trackInFlight,
  })

  const turnLifecycle = await registerMemoryTurnLifecycle({
    ctx, store, host, pluginName: name, lifetimeSignal: lifetime.signal, observe, getVisibleSeqs, getRecallStrategy,
    readBailianKey, refreshDigest: digestManager.refreshDigest, syncWorkspaceAnchors,
    scheduleVectorWarmup: warmups.scheduleVectorWarmup, scheduleModelIndexWarmup: warmups.scheduleModelIndexWarmup,
    scheduleInitialWarmupOnce: warmups.scheduleInitialWarmupOnce, preemptModelIndexWarmup: warmups.preemptModelIndexWarmup,
    recordRecallCache, recordSessionSearchHits, addHelpfulCandidates, trackInFlight,
    subagentProjections, rootCoreProjections, pendingRootDeltaCommits, lastZeroHitPreRecall,
    recentSearchHitsBySession, lastTurnRecalledIdsBySession, pendingTurnRecalledIdsBySession, turnHelpfulCandidates,
    turnAdoptionSignals, taintedSessions, trustedRelayMsgIds, liveObservedEvents, overflowedObservedSessions,
    sessionRecallTexts, hydratedRecallSessions,
  })
  lifecycle.abortSessionControllers = turnLifecycle.abortSessionControllers
  lifecycle.clearPluginState = () => {
    turnLifecycle.clearLifecycleState()
    digestManager.clear()
    trustedRelayMsgIds.clear()
    subagentProjections.clear()
    anchoredWorkspacePaths.clear()
  }

  // 注册在 apply() 末尾：Cordis 卸载按 LIFO 逆序执行，确保按四段式收口：
  // ① abort lifetime/timers -> ② 排空 inFlightTasks -> ③ flush/idle -> ④ store.close()
  ctx.effect(() => () => runOrderedTeardown())
}
