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
import { SessionId, type SessionEvent, type SessionSeq } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { AvenloCoreDbService, openCoreDb } from './core-db.ts'
import { attachMemoryDomainSync, recallOwnerGlobalMemories, type MemoryDomainChangeKind } from './owner-global-recall.ts'
import { MemoryStore } from './store.ts'
import { detectScopedHitContradictions } from './store-health.ts'
import { MemoryHost } from './approval.ts'
import {
  createMemoryEmbeddingResolver, readMemoryBailianKey, readRemoteEmbeddingKey, validateMemoryEmbeddingOptions,
} from './embedding.ts'
import { registerExperienceTools } from './experience-tools.ts'
import { registerMemoryTools } from './tools.ts'
import { isPetEphemeralSession } from './cues.ts'
import { errorMessage, isAbortError, pickDefined, touchLruMap, touchLruSet } from './internal-helpers.ts'
import {
  CausalOutcomeTracker, computeAdoptedMemoryIds, inferRecallQueryDomain, type RetrievalFeedbackKind,
} from './retrieval-harness.ts'
import { isStudyMemoryText, isUserCorrectionOrDissatisfaction } from './confirmation-policy.ts'
import { experienceCandidates } from './experience.ts'
import { isOwnerSource, isSkydiveContinuation, isSkydiveCueSession } from './sources.ts'
import { resolveWorkspaceAnchors } from './memory-cards.ts'
import {
  applyCommittedRootDelta,
  buildNextRootCoreProjection,
  buildRootCorePreStepDeltas,
  collectInvalidatedDeliveredCoreIds,
  extractRecallTexts,
  isAgentInReadOnlyPlanMode,
  matchDeliveredCoreRecords,
  normalizePetDigestCacheKey,
  PendingToolCueTracker,
  renderVoiceAndRecentForSession,
  resolvePreStepTurnId,
  resolvePreStepWorkspaceName,
  schedulePreStepUsagePromotion,
  seedForkSubagentPrivacy,
  settleTurnEndFeedbackAndPromotion,
  shouldRunPreStepRecall,
  type PendingRootDelta,
  type RecallMessageLike,
  type RootCoreProjection,
  type TextMessageLike,
} from './index-prestep-helpers.ts'
import { consolidateCues, MemoryUiRemote } from './remote.ts'
import { registerMemoryActivityProjection } from './session-activity-projection.ts'
import { enrichMemoryCardsWithModel, type ModelIndexRetryState } from './llm-index.ts'
import { bindBudgetLedgerOwner, budgetDynamicPreStepBlocks, getOrCreateStoreBudgetLedger } from './budget-ledger.ts'
import { memoryView } from './workspace.ts'
import { createScopedMemoryRead } from './scoped-read.ts'
import type { ScopedMemoryRead } from './scoped-read.ts'
import {
  computePedagogySuppressionKey, parsePedagogyTransferCheckPayload, type PedagogyTransferCheckInput,
} from './pedagogy-bridge.ts'
import {
  CODE_EXEC_EXFIL_TOOL_RE, EXTERNAL_TAINT_TOOL_RE, SHELL_EXEC_TOOL_RE, isCleanSameRootAgentMessage,
  isLiveNonSubagentRoot, registerSubagentMemoryProposeTool, renderSubagentWorkspaceSnapshot, resolveRootSessionId,
} from './subagent-bridge.ts'
import {
  MEMORY_BAILIAN_MODELS, MEMORY_BAILIAN_REGIONS, MEMORY_EMBEDDING_MODES, MEMORY_RECALL_STRATEGIES,
  type MemoryBailianEmbeddingSettings, type MemoryConsolidateService, type MemoryDigestService, type MemoryEmbeddingMode,
  type MemoryId, type MemoryLimits, type MemoryLocalEmbeddingSettings, type MemoryPetDigestItem,
  type MemoryPetDigestOptions, type MemoryRecallStrategy, type MemoryRecord,
  type MemoryRemoteEmbeddingSettings, type MemoryScope, type SessionMemoryLens,
} from './types.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Per-turn local BM25 `<recalled_memory>` context injected by `avenlo-memory` without mutating `runtime-context`. */
    'avenlo-memory': { kind: 'avenlo-memory' } & ContextFormed
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    avenloMemoryRead: ScopedMemoryRead
    avenloMemoryContext: {
      renderForSession(sessionId: string): string
      getSessionLens(sessionId: string): SessionMemoryLens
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
      readonly affectedIds?: readonly MemoryId[]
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
    /**
     * A practice verification produced a transfer assessment for review.
     * @mode emit
     * @param payload - Verification outcome, assistance history and suggested review rating.
     */
    'avenlo/pedagogy-transfer-check'(payload: PedagogyTransferCheckInput): void
  }
}

export type {
  MemoryAttentionItem, MemoryBailianEmbeddingSettings, MemoryBailianModel, MemoryBailianRegion, MemoryCategory,
  MemoryCodeDriftedItem, MemoryConsolidateResult, MemoryConsolidateService, MemoryConsolidateTrigger,
  MemoryContradictionPair, MemoryCue, MemoryCueKind, MemoryCueStatus, MemoryDigestService, MemoryDreamHygieneResult,
  MemoryDuplicateCluster, MemoryEmbeddingConfig, MemoryEmbeddingMode, MemoryFlakyProcedureItem, MemoryHealthGrade,
  MemoryHealthReport, MemoryId, MemoryLimits, MemoryLocalEmbeddingSettings, MemoryPetDigestItem, MemoryPetDigestOptions,
  MemoryRecallOutcome, MemoryRecallStrategy, MemoryRemoteEmbeddingSettings, MemoryRevertResult, MemoryRotCandidate,
  MemorySource, MemoryTopicBucketSummary, ProceduralSkillSpec, RecentNoteInput, RecentWriter, SessionMemoryLens,
  SessionMemoryPolicy,
} from './types.ts'
export { MEMORY_BAILIAN_MODELS, MEMORY_BAILIAN_REGIONS, MEMORY_EMBEDDING_MODES, MEMORY_RECALL_STRATEGIES } from './types.ts'
export { AvenloCoreDbService, closeAllCoreDbs, closeCoreDb, getCoreDbPoolStats, initAvenloCoreSchema, openCoreDb, resolveCoreDbPath } from './core-db.ts'
export type { AvenloCoreDomain, AvenloCoreDomainEvent, AvenloCoreDomainListener, CoreDbPoolStats } from './core-db.ts'
export { computeEbbinghausScore, MAX_BM25_CACHE, RECENT_HARD_BYTES, writeRecent } from './store.ts'
export { CueBuffer, CUE_PROMPT_THRESHOLD, MAX_CUE_BUFFER_ITEMS } from './cues.ts'
export { isKnowledgeBaseDuplicateText, matchesMultiTurnWrite, passesSemanticSafetyGate } from './authority.ts'
export { MIN_COSINE_SIMILARITY } from './semantic.ts'
export type { VectorCacheLike } from './runtime-db.ts'
export { applyRetrievalFeedback, CausalOutcomeTracker, DEFAULT_MEMO_HARNESS_KNOBS, defaultMemoHarnessState, evaluateTurnCausalOutcome, isVerificationToolCall, MAX_CAUSAL_EVALUATED_TURNS, parseMemoHarnessState } from './retrieval-harness.ts'
export type { CausalToolRecord, MemoHarnessKnobs, MemoHarnessState, MemoHarnessStats, RetrievalFeedbackEvent, RetrievalFeedbackKind, TurnCausalDecision, TurnCausalInput } from './retrieval-harness.ts'
export { assertSafeWorkspaceMetadataPaths, collectConcreteAnchoredPaths, extractAnchoredWorkspacePaths, MemoryCodeLivenessChecker, normalizeWorkspaceRelativePath } from './code-grounding.ts'
export type { CodeLivenessStatus, ExtractAnchoredWorkspacePathsInput, MemoryCodeLivenessCheckerOptions, SafeRelativePathResult, WorkspaceMetadataPathsInput } from './code-grounding.ts'
export { CANONICAL_TECH_SLOTS, evaluateSlotFirewall, extractSlotsFromText, formatActiveSlotProfileKey, resolveActiveSlotProfile, WorkspaceManifestCache } from './slot-firewall.ts'
export type { ActiveSlotProfile, CanonicalTechSlot, ResolveActiveSlotProfileParams, SlotExtractionOptions, SlotFirewallDecision, SlotValueSet } from './slot-firewall.ts'
export { MIN_BM25_SCORE, prepareBM25Tokens, STOP_HAN_CHARS } from './bm25.ts'
export type { WeightedToken } from './bm25.ts'
export { createMemoryEmbeddingResolver, readMemoryBailianKey, readRemoteEmbeddingKey, resolveBailianMemoryEmbedding, resolveLocalMemoryEmbedding, resolveRemoteMemoryEmbedding, validateMemoryEmbeddingOptions } from './embedding.ts'
export { computeRecordRevisionHash, enrichMemoryCardsWithModel, rerankRecallCandidates } from './llm-index.ts'
export type { MemoryLiveEmbeddingOptions, ResolvedMemoryEmbedding } from './embedding.ts'
export { consolidateCues, MemoryUiRemote } from './remote.ts'
export { advanceFsrsState, classifyTransferability, computeFsrsRetrievability, computeStudyReviewUrgency, createInitialFsrsState, extractDeterministicSlotKey, extractEntityKeys, isFsrsTrackedStudyRecord } from './fsrs.ts'
export { computeVersionCausalClosure, readCommitHead, readMemoryOpsSince } from './ops-log.ts'
export { computeCardRelativePath, resolveWorkspaceAnchors, sanitizePathSegment, scanLocalCardEdits, syncMaterializedCards } from './memory-cards.ts'
export { closeAllRuntimeDbs, closeRuntimeDb, createRuntimeVectorCache, DEFAULT_RUNTIME_DB_IDLE_CLOSE_MS, getRuntimeDbPoolStats, isRecordValidAtTime, MAX_OPEN_RUNTIME_DB_HANDLES, MAX_STALE_SUSPECT_CLOSURE, MemoryRuntimeDb, runBipartitePPR } from './runtime-db.ts'
export type { BipartitePprTemporalFilter, RuntimeDbPoolStats } from './runtime-db.ts'
export { computeMemRlProceduralMultiplier, isProceduralSkillCandidate, MAX_STAGE1_EXACT_IDENT_BOOST, rerankProceduralCandidatesWithQValue } from './store-recall.ts'
export type { BM25CacheStats } from './store-recall.ts'
export { buildAutonomousRecoveryProposal, distillProceduralSkill, experienceCandidates } from './experience.ts'
export type { AutonomousRecoveryDraftInput, ExperienceCandidate, PlannedAutonomousRecoveryDraft } from './experience.ts'
export { classifyTurnCompartment, evaluateCompartmentForPassiveRecall, isUserCorrectionOrDissatisfaction } from './confirmation-policy.ts'
export type { CompartmentEvaluationResult, EvaluateCompartmentParams, TurnCompartment } from './confirmation-policy.ts'
export { AUTO_RECALL_CIRCUIT_BREAK_SCORE, CAUSAL_REGRESSION_DELTA, CAUSAL_VERIFIED_PASS_DELTA, CORE_MEMORY_CIRCUIT_BREAK_SCORE, UNADOPTED_UTILITY_FLOOR, UTILITY_MAX_SCORE, UTILITY_MIN_SCORE } from './store-usage.ts'
export { registerMemoryToolWithDeferral } from './tools.ts'
export { isLiveNonSubagentRoot, isSubagentExternallyTainted, registerSubagentMemoryProposeTool, renderSubagentWorkspaceSnapshot, resolveRootSessionId } from './subagent-bridge.ts'
export { buildMemoryTopicDirectory, MAX_INDEX_BUCKETS, MIN_INDEX_BUDGET_BYTES, MIN_OVERFLOW_FOR_INDEX, renderMemoryIndexBlock } from './memory-index-dir.ts'
export { buildSafeMergeProposalText, inspectMemoryHealth } from './memory-health.ts'
export type { InspectMemoryHealthParams } from './memory-health.ts'
export { hasEquivalentPendingMergeDraft, MAX_DREAM_HYGIENE_DRAFTS_PER_RUN, runDreamHygieneStaging } from './dream-hygiene.ts'
export { buildEmergentScenes, deriveMemoryScene, matchesMemoryScene, type MemorySceneSummary } from './emergent-scenes.ts'
export { closeEpisodicTimelineDb, EpisodicTimelineStore, getEpisodicDbPoolStats, isRecordValidBiTemporal, type BiTemporalQuery, type EpisodicEventInput, type EpisodicEventKind, type EpisodicEventRecord, type EpisodicQueryOptions } from './episodic-timeline.ts'
export { computeFadeMemStrength, computeFadeMemTieBreakBonus, scoreMemorySurprise, shouldPrioritizeMemoryWrite, type SurpriseReason, type SurpriseScoreOptions, type SurpriseScoreResult } from './surprise-fade.ts'
export { detectPersonalFactQuery, evaluateEpistemicRecallState, formatEpistemicGateContext, isTombstonedMemoryText, MemoryTombstoneStore, type EpistemicRecallEvaluation, type EpistemicRecallStatus, type MemoryTombstoneEntry } from './tombstone-abstention.ts'
export { AssociativeGraphIndex, consolidateEpisodicCluster, extractAssociativeAnchors, MAX_ANCHOR_DEGREE, mergeAssociativeScoredHits, packMemoryContextByBudget, type AssociativeRecallHit, type ConsolidatedSemanticDraft, type PackedBudgetEntry } from './associative-consolidation.ts'
export { applyReuseReinforcement, buildTemporalEvolveBounds, classifyReusableKind, computeEffectiveTier, computeReusableRecallBoost, describeEvolutionPrimitive, evaluateMemoryValue, evaluateShortTermPromotion, isLowSignalMemoryChatter, isSilentComplianceBehavioralRecord, resolveMemoryConflict, scopeSpecificityRank, selectExpiredShortTermIds, SHORT_TERM_PROMOTION_REUSE_THRESHOLD, type ConflictArbitrationResult, type MemoryValueCandidateInput } from './memory-governance.ts'
export { isTrivialPreRecallQuery, normalizePetDigestCacheKey, shouldRunPreStepRecall } from './index-prestep-helpers.ts'
export { applyConflictResolutionInDocument, planConsolidationCandidateGate, requiresConsolidationConflictDraft, type ConsolidationGatePlan } from './memory-governance-ops.ts'
export { analyzeCausalBeliefRipple, type CausalRippleAlert, type CausalRippleClassification, type CausalRippleNodeAssessment, type CausalRippleReport, type CausalRippleSuggestedAction, type RippleRepairProposal } from './causal-belief-ripple.ts'
export { detectProspectiveIntent, formatProspectiveReminderBlock, matchProspectiveTriggers, normalizeCommitmentKey, ProspectiveMemoryStore, type CreateProspectiveTriggerInput, type DetectedProspectiveIntent, type ProspectiveCadence, type ProspectiveMatchContext, type ProspectiveStatus, type ProspectiveTrigger, type ProspectiveTriggerMatch, type ProspectiveTriggerType } from './prospective-memory.ts'
export { MemoryV3Companion, type PreStepV3Enrichment } from './v3-companion.ts'
export { BudgetLedger, budgetDynamicPreStepBlocks, configureBackgroundBudgetLedger, configureTurnDynamicTokenBudget, DEFAULT_BACKGROUND_BUDGET_WINDOW, estimateMemoryTokenCount, getOrCreateStoreBudgetLedger, reserveBackgroundExtraCall, resolveDailyBackgroundBudgetWindow } from './budget-ledger.ts'
export { decodeStrictBatchDecisions, isVerbatimQuoteInSources, validateToolQuotedEvidence } from './decision-decoder.ts'
export { advanceWriteGateSnapshotRev, captureStoreWriteGateSnapshot, captureWriteGateSnapshot, commitWithWriteGate, isWriteGateStaleOutcome, validateWriteGateSnapshot, WriteGateStaleError } from './write-gate.ts'
export type { DreamHygieneDraftSink, RunDreamHygieneStagingParams } from './dream-hygiene.ts'
export { computeAdoptedMemoryIds, computeBayesianReliabilityMultiplier, inferRecallQueryDomain, resolveHarnessKnobsForDomain } from './retrieval-harness.ts'

const embeddingScopeFields = {
  authorizeGlobal: z.boolean().default(false),
  authorizeSession: z.boolean().default(false),
  workspaceIds: z.array(z.string().pattern(/\S/u).required()).default([]),
}
const embeddingModeSchema = z.union([...MEMORY_EMBEDDING_MODES]).volatile()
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
const recallStrategySchema = z.union([...MEMORY_RECALL_STRATEGIES]).volatile()

/** Avenlo 记忆插件部署配置：支持下调近期投影硬顶，以及热切换的本地/百炼/通用远端混合检索与模型优先召回策略。 */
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
/** 缺少 `sessionQuery` 时单会话内存观察事件镜像硬顶；超限即释放缓冲并按来源不完整 Fail-Closed。 */
export const MAX_FALLBACK_OBSERVED_EVENTS = 2_000

const COMPACTION_CONSOLIDATE_DEBOUNCE_MS = 1200
const COMPACTION_CONSOLIDATE_RETRY_MS = 3000
const MAX_COMPACTION_CONSOLIDATE_ATTEMPTS = 3
const MAX_SESSION_AUTONOMOUS_RECOVERY_DRAFTS = 2
const MAX_INVALIDATION_DELTA = 8
const MAX_CORE_UPDATE_DELTA = 6
const MUTATING_WORKSPACE_TOOL_RE =
  /(?:write|edit|patch|delete|remove|unlink|rename|move|create|apply_edits|shell|bash|exec|run_command|run_code)/iu

const LENS_POLICY_BLOCKS: Record<SessionMemoryLens, string> = {
  incognito: '<memory_policy>\n用户已将当前会话切换为「无痕模式」，本会话暂停引用长期记忆，请忽略前文注入的历史记忆。\n</memory_policy>',
  workspace:
    '<memory_policy>\n用户已将当前会话切换为「仅本项目模式」，本会话仅参考当前工作区与本会话记忆，请勿引用跨项目全局记忆。\n</memory_policy>',
  full: '<memory_policy>\n用户已恢复当前会话的完整记忆模式，可正常参考适用范围内的长期记忆。\n</memory_policy>',
}

type SubagentProjection = {
  readonly rootSessionId: SessionId
  snapshotInjected: boolean
  readonly projectedIds: Set<MemoryId>
  readonly invalidatedIds: Set<MemoryId>
  readonly revokedByForget: Set<MemoryId>
  inheritedPrivacy: boolean
}
type VisibleSeqsCacheEntry = {
  readonly nodesRef: readonly number[]
  readonly length: number
  readonly lastSeq: number | undefined
  readonly replaceGeneration: number
  readonly seqs: ReadonlySet<number>
}
type TurnAdoptionSignal = { turn: number; readonly assistantParts: string[]; readonly toolArgParts: string[] }

function joinNonCompanionText(content: readonly { readonly type: string; readonly text?: string }[]): string | undefined {
  const joined = content
    .filter((b): b is { readonly type: 'text'; readonly text: string } => b.type === 'text' && typeof b.text === 'string')
    .map(b => b.text).join('\n').trim()
  return joined.length > 0 && !joined.startsWith('[avenlo-companion:') ? joined : undefined
}

function readMessageId(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined
}

interface LaunchEnvReader {
  get(name: string): { readonly value?: unknown } | undefined
}
interface VolatileValueGetter {
  get(): unknown
}
interface CompanionSilentProvider {
  silent(): boolean
}
function isLaunchEnvReader(value: unknown): value is LaunchEnvReader {
  return typeof value === 'object' && value !== null && 'get' in value && typeof value.get === 'function'
}
function isVolatileValueGetter(value: unknown): value is VolatileValueGetter {
  return typeof value === 'object' && value !== null && 'get' in value && typeof value.get === 'function'
}
function isCompanionSilentProvider(value: unknown): value is CompanionSilentProvider {
  return typeof value === 'object' && value !== null && 'silent' in value && typeof value.silent === 'function'
}

function readLaunchEnv(ctx: Context, envName: string): string | undefined {
  const launchEnv: unknown = (ctx as { get(key: string): unknown }).get('launchEnvironment')
  if (!isLaunchEnvReader(launchEnv)) return undefined
  const entry = launchEnv.get(envName)
  if (entry === undefined) return undefined
  return typeof entry.value === 'string' && entry.value.trim().length > 0 ? entry.value : undefined
}

function resolveRecallStrategy(config: Config): MemoryRecallStrategy {
  const raw: unknown = config.recallStrategy
  const value: unknown = isVolatileValueGetter(raw) ? raw.get() : raw
  return value === 'model-first' || value === 'embedding-only' || value === 'lexical' ? value : 'lexical'
}

function isCompanionSilent(ctx: Context): boolean {
  const svc: unknown = (ctx as { get(key: string): unknown }).get('avenloCompanion')
  return isCompanionSilentProvider(svc) && svc.silent()
}

function findLiveRoot(ctx: Context, sessionId: SessionId): Agent | undefined {
  const agents = ctx.get('agents')
  return agents?.roots().find(c => c.session.id === sessionId && isLiveNonSubagentRoot(agents, c))
}

/**
 * 在本 Host fiber 打开唯一存储和 provider；Agent 生命周期登记长期记忆与经历工具。
 * @param ctx - 插件运行时 Cordis 上下文。
 * @param config - 近期硬顶与热切换向量检索配置。
 */
export async function apply(ctx: Context, config: Config = {}): Promise<void> {
  const lifetime = new AbortController()
  const pendingCompactionConsolidations = new Map<SessionId, { attempts: number }>()
  const compactionTimers = new Map<SessionId, ReturnType<typeof setTimeout>>()
  const clearCompactionConsolidation = (sessionId: SessionId): void => {
    pendingCompactionConsolidations.delete(sessionId)
    const timer = compactionTimers.get(sessionId)
    if (timer !== undefined) { clearTimeout(timer); compactionTimers.delete(sessionId) }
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
    const tracked = task.then(() => { inFlightTasks.delete(tracked) }, () => { inFlightTasks.delete(tracked) })
    inFlightTasks.add(tracked)
    return task
  }
  const lifecycle: {
    coreDb?: AvenloCoreDbService
    store?: MemoryStore
    abortSessionControllers?: () => void
    clearPluginState?: () => void
  } = {}
  const isLifetimeDisposed = (): boolean => lifetime.signal.aborted
  let teardownPromise: Promise<void> | undefined
  const abortTimersAndLifetime = (): void => {
    for (const timer of [deferredAnchorTimer, vectorWarmupTimer, modelIndexWarmupTimer]) {
      if (timer !== undefined) clearTimeout(timer)
    }
    deferredAnchorTimer = undefined; vectorWarmupTimer = undefined; modelIndexWarmupTimer = undefined
    modelIndexWarmupCtrl?.abort(new Error('avenlo-memory disposed')); modelIndexWarmupCtrl = undefined
    failedModelIndexAttempts.clear()
    for (const timer of compactionTimers.values()) clearTimeout(timer)
    compactionTimers.clear(); pendingCompactionConsolidations.clear()
    lifecycle.abortSessionControllers?.()
    lifetime.abort(new Error('avenlo-memory disposed'))
  }
  const runOrderedTeardown = (): Promise<void> => {
    if (teardownPromise !== undefined) return teardownPromise
    teardownPromise = (async () => {
      // ① abort lifetime/timers -> ② 排空 inFlightTasks -> ③ 刷盘与队列空闲 -> ④ close Store 与 RuntimeDb
      abortTimersAndLifetime()
      while (inFlightTasks.size > 0) await Promise.allSettled([...inFlightTasks])
      lifecycle.clearPluginState?.()
      if (lifecycle.store !== undefined) {
        await lifecycle.store.flushDirtyUsageStats().catch((error: unknown) => {
          ctx.logger.warn('avenlo-memory: flushDirtyUsageStats failed on dispose: %s', error)
        })
        await lifecycle.store.idle()
        lifecycle.store.close()
      }
      lifecycle.coreDb?.close()
    })()
    return teardownPromise
  }
  ctx.effect(() => () => runOrderedTeardown())

  const readBailianKey = () => readMemoryBailianKey(ctx.get('credentials'), process.env, n => readLaunchEnv(ctx, n))
  const getRecallStrategy = () => resolveRecallStrategy(config)
  const resolveEmbedding = createMemoryEmbeddingResolver(config, {
    isWorkspaceRegistered: wsId => ctx.get('workspaceRegistry')?.get(WorkspaceId(wsId)) !== undefined,
    readBailianKey,
    readRemoteKey: settings => readRemoteEmbeddingKey(settings, ctx.get('credentials'), process.env, n => readLaunchEnv(ctx, n)),
  })
  const digestSubscribers = new Set<(items: readonly MemoryPetDigestItem[]) => void>()
  type CachedPetDigestEntry = {
    readonly items: readonly MemoryPetDigestItem[]
    readonly builtAt: number
    readonly nextStaleAt: number
    readonly storeRevision: string
  }
  const MAX_PET_DIGEST_CACHE_KEYS = 16
  const DEFAULT_PET_DIGEST_KEY = normalizePetDigestCacheKey()
  const cachedDigests = new Map<string, CachedPetDigestEntry>()
  let lastNotifiedDigestRevision: string | undefined
  const refreshDigest = () => {
    if (lifetime.signal.aborted) { cachedDigests.clear(); return }
    const storeRevision = store.getPetDigestRevision()
    if (storeRevision === lastNotifiedDigestRevision) return
    lastNotifiedDigestRevision = storeRevision
    cachedDigests.clear()
    const now = Date.now()
    const defaultEntry: CachedPetDigestEntry = { builtAt: now, storeRevision, ...store.getPetDigestSnapshot(now) }
    touchLruMap(cachedDigests, DEFAULT_PET_DIGEST_KEY, defaultEntry, MAX_PET_DIGEST_CACHE_KEYS)
    for (const listener of [...digestSubscribers]) {
      try { listener(defaultEntry.items) } catch (listenerError) {
        ctx.logger.debug('avenlo-memory: digest subscriber isolated error: %s', listenerError)
      }
    }
  }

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
  const scheduleVectorWarmup = () => {
    if (lifetime.signal.aborted || store.getResolvedEmbedding().mode === 'lexical') return
    if (vectorWarmupTimer !== undefined) clearTimeout(vectorWarmupTimer)
    vectorWarmupTimer = setTimeout(() => {
      vectorWarmupTimer = undefined
      if (lifetime.signal.aborted || store.getResolvedEmbedding().mode === 'lexical') return
      void trackInFlight(store.warmVectorsAsync(lifetime.signal, 32).catch((error: unknown) => {
        if (!lifetime.signal.aborted) ctx.logger.debug('avenlo-memory: vector warmup deferred: %s', error)
      }))
    }, 1500)
    vectorWarmupTimer.unref()
  }
  const scheduleModelIndexWarmup = () => {
    if (lifetime.signal.aborted || getRecallStrategy() !== 'model-first') return
    if (modelIndexWarmupTimer !== undefined) clearTimeout(modelIndexWarmupTimer)
    modelIndexWarmupTimer = setTimeout(() => {
      modelIndexWarmupTimer = undefined
      if (lifetime.signal.aborted || modelIndexWarmupInFlight || getRecallStrategy() !== 'model-first') return
      const agents = ctx.get('agents')
      const idleRoot = agents?.roots().find(c =>
        isLiveNonSubagentRoot(agents, c) && c.status === 'idle' && c.inbox.nextTurn.length + c.inbox.nextStep.length === 0,
      )
      if (idleRoot === undefined) return
      let view: ReturnType<typeof memoryView>
      try { view = memoryView(ctx, idleRoot.session.id) } catch (error) {
        ctx.logger.debug('avenlo-memory: model index warmup view unavailable: %s', error); return
      }
      modelIndexWarmupInFlight = true
      const warmupCtrl = new AbortController()
      modelIndexWarmupCtrl = warmupCtrl
      const warmupSignal = AbortSignal.any([lifetime.signal, warmupCtrl.signal])
      void trackInFlight(enrichMemoryCardsWithModel({
        ctx, agent: idleRoot, store, view, signal: warmupSignal, maxBatch: 8, failedAttempts: failedModelIndexAttempts,
      }).catch((error: unknown) => {
        if (!warmupSignal.aborted) ctx.logger.debug('avenlo-memory: model index warmup deferred: %s', error)
      }).finally(() => {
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
        .then((identity) => { if (!lifetime.signal.aborted) store.registerWorkspaceAnchor(ws.id, identity) })
        .catch((error: unknown) => {
          ctx.logger.debug('avenlo-memory: workspace anchor resolution deferred (%s): %s', ws.id, error)
        }))
    }
  }

  const coreDbPath = dshHomePath('avenlo', 'avenlo-core.sqlite')
  const coreDb = openCoreDb(coreDbPath)
  lifecycle.coreDb = coreDb

  const handleMemoryChanged = (detail: { readonly kind: MemoryDomainChangeKind; readonly affectedIds?: readonly MemoryId[] }) => {
    if (lifetime.signal.aborted) return
    const affectedSet = new Set<MemoryId>(detail.affectedIds ?? [])
    for (const proj of subagentProjections.values()) {
      for (const id of proj.projectedIds) {
        if (!affectedSet.has(id) && store.get(id) !== undefined) continue
        proj.projectedIds.delete(id); proj.invalidatedIds.add(id)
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
    refreshDigest()
    if (detail.kind === 'correct') scheduleModelIndexWarmup()
    ctx.emit('avenlo/memory-changed', detail)
  }
  const handleMemoryUpdated = (detail: { readonly kind: 'remember' | 'approve' | 'preference' }) => {
    if (lifetime.signal.aborted) return
    refreshDigest()
    if (detail.kind === 'remember' || detail.kind === 'approve') { scheduleVectorWarmup(); scheduleModelIndexWarmup() }
    ctx.emit('avenlo/memory-updated', detail)
  }
  const store = await MemoryStore.open(
    coreDbPath, config,
    (sessionId) => {
      lifetime.signal.throwIfAborted()
      const agents = ctx.get('agents')
      if (isPetEphemeralSession(sessionId)) {
        if (!(agents?.roots().some(c => isLiveNonSubagentRoot(agents, c)) ?? false)) {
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
    () => { if (!lifetime.signal.aborted) refreshDigest() },
    { coreDb, cardsExportDir: dshHomePath('avenlo', 'memory') },
  ).catch((error: unknown) => { ctx.logger.error('avenlo-memory: startup failed (%s): %s', coreDbPath, error); throw error })
  lifecycle.store = store
  ctx.provide('avenloCoreDb', coreDb)
  const unsubDigestRevisions = store.subscribeRevisions(() => { if (!lifetime.signal.aborted) refreshDigest() })
  lifetime.signal.addEventListener('abort', unsubDigestRevisions, { once: true })
  attachMemoryDomainSync({ coreDb, store, signal: lifetime.signal, instanceId: store.instanceId,
    onSynced: refreshDigest, onMemoryChanged: handleMemoryChanged, onMemoryUpdated: handleMemoryUpdated })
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
    return typeof ws?.path === 'string' && ws.path.trim().length > 0 ? ws.path : undefined
  })
  syncRegisteredWorkspaceAnchors()
  deferredAnchorTimer = setTimeout(() => {
    deferredAnchorTimer = undefined; if (!lifetime.signal.aborted) syncRegisteredWorkspaceAnchors()
  }, 0)
  deferredAnchorTimer.unref()

  const causalTracker = new CausalOutcomeTracker()
  const pendingMutatingToolCalls = new Set<string>()
  const pendingToolCues = new PendingToolCueTracker()
  const invalidateLivenessForSession = (sessionId: SessionId) => {
    let wsId: WorkspaceId | undefined
    try { wsId = memoryView(ctx, sessionId).workspaceId } catch (error) {
      ctx.logger.debug('avenlo-memory: workspace root unavailable for liveness invalidation (%s): %s', sessionId, error)
    }
    store.invalidateCodeLivenessCache(store.resolveWorkspaceRoot(wsId))
  }
  const scheduleInitialWarmupOnce = (): void => {
    if (initialWarmupScheduled || lifetime.signal.aborted) return
    initialWarmupScheduled = true; scheduleVectorWarmup(); scheduleModelIndexWarmup()
  }
  const handleConfigRefresh = () => { store.notifyConfigChanged(); scheduleVectorWarmup(); scheduleModelIndexWarmup() }
  ctx.on('internal/config', function (this: Fiber, _raw, next) {
    const raw: unknown = next()
    if (this === ctx.fiber && !lifetime.signal.aborted) {
      validateMemoryEmbeddingOptions(Config(raw as Parameters<typeof Config>[0])); handleConfigRefresh()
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
  const visibleSeqsCache = new WeakMap<Agent['session'], VisibleSeqsCacheEntry>()
  const getVisibleSeqs = (session: Agent['session']): ReadonlySet<number> => {
    const { nodes, replaceGeneration } = session.surface
    const length = nodes.length, lastSeq = length > 0 ? nodes[length - 1] : undefined
    const cached = visibleSeqsCache.get(session)
    if (
      cached !== undefined && cached.nodesRef === nodes && cached.length === length
      && cached.lastSeq === lastSeq && cached.replaceGeneration === replaceGeneration
    ) return cached.seqs
    const seqs = new Set<number>(nodes)
    visibleSeqsCache.set(session, { nodesRef: nodes, length, lastSeq, replaceGeneration, seqs })
    return seqs
  }

  ctx.provide('avenloMemoryRead', createScopedMemoryRead(ctx, store, lifetime.signal))
  ctx.provide('avenloMemoryContext', {
    renderForSession: (sessionId: string): string => {
      if (lifetime.signal.aborted) return ''
      const agent = ctx.get('agents')?.list().find(candidate => candidate.session.id === sessionId)
      return agent === undefined ? '' : renderVoiceAndRecentForSession(ctx, store, sessionId, getVisibleSeqs(agent.session))
    },
    getSessionLens: (sessionId: string): SessionMemoryLens => {
      const trimmed = sessionId.trim()
      if (lifetime.signal.aborted || trimmed.length === 0) return 'full'
      const sid = SessionId(trimmed)
      try {
        return store.applySessionPolicyToView(memoryView(ctx, sid)).lens ?? 'full'
      } catch (error) {
        ctx.logger.debug('avenlo-memory: getSessionLens fallback (%s): %s', trimmed, error)
        return store.getSessionPolicy(sid).lens
      }
    },
    hasLiveMemory: (memoryId: string): boolean => !lifetime.signal.aborted && store.hasLiveMemory(memoryId),
    isTombstoned: (text, scope, options) => !lifetime.signal.aborted && store.v3.isTombstoned(text, scope, options),
    classifyMemoryIds: (ids: readonly string[]) => {
      const liveIds = new Set<string>(), missingIds = new Set<string>()
      if (lifetime.signal.aborted) return { liveIds, missingIds }
      for (const rawId of ids) {
        const trimmed = rawId.trim()
        if (trimmed.length === 0) continue
        if (store.hasLiveMemory(trimmed)) liveIds.add(trimmed)
        else missingIds.add(trimmed)
      }
      return { liveIds, missingIds }
    },
  })

  const pendingShadows = new Map<SessionId, Set<number>>()
  const liveObservedEvents = new Map<SessionId, SessionEvent[]>()
  const overflowedObservedSessions = new Set<SessionId>()
  const sessionRecallTexts = new Map<SessionId, Map<number, readonly string[]>>()
  const hydratedRecallSessions = new Set<SessionId>()

  const observe = async (sessionId: SessionId, signal: AbortSignal) => {
    lifetime.signal.throwIfAborted(); signal.throwIfAborted()
    const query = ctx.get('sessionQuery')
    if (query !== undefined) return query.observeSession(sessionId, { signal, projectionMode: 'none' })
    const session = ctx.get('sessions')?.get(sessionId)
    if (session === undefined) throw new Error('memory: 当前会话不可观察。')
    if (overflowedObservedSessions.has(sessionId)) {
      throw new Error('memory: 当前会话的来源记录不完整（超出无 sessionQuery 镜像上限）。')
    }
    const events = liveObservedEvents.get(sessionId) ?? []
    const observedFrom = events[0]?.seq ?? session.seq
    if (observedFrom > session.inheritedEventCount || observedFrom + events.length !== session.seq) {
      throw new Error('memory: 当前会话的来源记录不完整。')
    }
    return { events: [...events], inheritedEventCount: session.inheritedEventCount, [Symbol.dispose]() {} }
  }

  ctx.provide('avenloMemoryDigest', {
    getPetDigest: (now = Date.now(), options?: MemoryPetDigestOptions) => {
      if (lifetime.signal.aborted) return []
      store.syncIfStaleOnDiskSyncReadOnly()
      const safeNow = Number.isFinite(now) ? now : Date.now()
      const cacheKey = normalizePetDigestCacheKey(options)
      const storeRevision = store.getPetDigestRevision()
      let entry = cachedDigests.get(cacheKey)
      if (entry === undefined || entry.storeRevision !== storeRevision || safeNow >= entry.nextStaleAt || safeNow < entry.builtAt) {
        entry = { builtAt: safeNow, storeRevision, ...store.getPetDigestSnapshot(safeNow, options) }
      }
      touchLruMap(cachedDigests, cacheKey, entry, MAX_PET_DIGEST_CACHE_KEYS)
      return entry.items
    },
    subscribe: (listener) => {
      if (lifetime.signal.aborted) return () => {}
      digestSubscribers.add(listener)
      return () => { digestSubscribers.delete(listener) }
    },
    recallOwnerGlobal: (query, limit, options) => (lifetime.signal.aborted ? [] : recallOwnerGlobalMemories(store, query, limit, options)),
  })
  ctx.provide('avenloMemoryConsolidate', {
    hasUnconsolidatedCues: (sessionId?: string) => (lifetime.signal.aborted ? false : store.getCueStatus(sessionId).count > 0),
    needsHygieneConsolidation: (sessionId?: string) => {
      if (lifetime.signal.aborted) return false
      const view = sessionId !== undefined && sessionId.trim().length > 0 && !sessionId.startsWith('avenlo-pet:')
        ? memoryView(ctx, sessionId as SessionId) : undefined
      return store.drafts().filter(d => d.draftReason === 'dream-hygiene').length < 3
        && store.inspectHealth(view).duplicates.length > 0
    },
    consolidateDream: async (sessionId: string, dayOrSignal?: string | AbortSignal, signal?: AbortSignal) => {
      const dreamDay = typeof dayOrSignal === 'string' ? dayOrSignal : undefined
      const callerSignal = typeof dayOrSignal === 'object' ? dayOrSignal : signal
      const combined = callerSignal === undefined ? lifetime.signal : AbortSignal.any([lifetime.signal, callerSignal])
      return trackInFlight(consolidateCues({
        ctx, store, sessionId, trigger: 'dream', ...pickDefined({ dreamDay }),
        signal: combined, observe, recallStrategy: getRecallStrategy(), trackBackgroundTask: trackInFlight,
      }))
    },
    recordEphemeralCue: async (payload) => {
      if (isLifetimeDisposed() || (typeof payload.sessionId === 'string' && isSkydiveCueSession(payload.sessionId))) return undefined
      const added = await trackInFlight(store.recordEphemeralCue(payload, lifetime.signal))
      if (added !== undefined && !isLifetimeDisposed()) refreshDigest()
      return added
    },
    listPendingPetSessionIds: () => (lifetime.signal.aborted ? [] : store.listPendingPetSessionIds()),
  })
  new MemoryUiRemote(ctx, store, host, lifetime.signal, observe, getRecallStrategy, trackInFlight)
  registerMemoryActivityProjection(ctx)

  ctx.systemPrompt.context({
    name: 'avenlo-memory:recent', order: 230, required: true, interpolate: false,
    text: (context) => {
      if (lifetime.signal.aborted) return ''
      const agent = context.agent
      if (agent === undefined || !isLiveNonSubagentRoot(ctx.get('agents'), agent)) return ''
      syncRegisteredWorkspaceAnchors()
      const visibleSeqs = getVisibleSeqs(agent.session)
      const view = store.applySessionPolicyToView(memoryView(ctx, agent.session.id))
      const currentLens: SessionMemoryLens = view.lens ?? 'full'
      const maxRecentBytes = config.maxRecentBytes ?? 4096
      const replaceGeneration = agent.session.surface.replaceGeneration
      const workspaceKey = view.workspaceId === undefined ? undefined : String(view.workspaceId)
      const existing = rootCoreProjections.get(agent.session.id)
      if (currentLens === 'incognito') {
        pendingRootDeltaCommits.delete(agent.session.id)
        if (existing !== undefined) {
          existing.lens = 'incognito'
          existing.frozenCoreText = ''
          existing.deliveredCoreIds.clear()
          existing.truncatedCoreIds.clear()
          existing.pendingInvalidations.clear()
        }
        return ''
      }
      const structuralReset = existing === undefined || !existing.baselineCommitted
        || existing.lens === 'incognito'
        || existing.replaceGeneration !== replaceGeneration || existing.workspaceId !== workspaceKey
        || existing.maxRecentBytes !== maxRecentBytes
      const invalidatedCoreIds = structuralReset ? [] : collectInvalidatedDeliveredCoreIds(existing, store, view)
      if (structuralReset || invalidatedCoreIds.length > 0) {
        pendingRootDeltaCommits.delete(agent.session.id)
        const firstTurnQuery = context.pendingUserTexts?.join('\n').trim()
        const snap = store.renderStableContextSnapshot(
          agent.session.id, visibleSeqs, view, maxRecentBytes,
          firstTurnQuery !== undefined && firstTurnQuery.length > 0 ? { query: firstTurnQuery } : undefined,
        )
        rootCoreProjections.set(agent.session.id, buildNextRootCoreProjection({
          existing, structuralReset, invalidatedCoreIds, replaceGeneration, workspaceKey,
          maxRecentBytes, currentLens, snap, session: agent.session, pluginName: name,
        }))
        return snap.text
      }
      return store.renderStableWithFrozenCore(agent.session.id, visibleSeqs, view, existing.frozenCoreText, maxRecentBytes)
    },
  })

  const recordRecallCache = (sessionId: SessionId, seq: number, texts: readonly string[]): void => {
    const bySeq = sessionRecallTexts.get(sessionId) ?? new Map<number, readonly string[]>()
    sessionRecallTexts.set(sessionId, bySeq)
    touchLruMap(bySeq, seq, texts, 64)
  }

  const extractRecentlyRecalledTexts = async (
    agent: Agent, messages: readonly RecallMessageLike[], combinedSignal: AbortSignal,
  ): Promise<ReadonlySet<string>> => {
    const texts = new Set<string>()
    let inspected = 0
    const nodes = agent.session.surface.nodes
    if (nodes.length > 0 && !hydratedRecallSessions.has(agent.session.id)) {
      hydratedRecallSessions.add(agent.session.id)
      const query = ctx.get('sessionQuery'), lastSeq = nodes[nodes.length - 1]
      if (query !== undefined && lastSeq !== undefined) {
        try {
          const window = await query.readEvent(
            { sessionId: agent.session.id, seq: lastSeq, before: Math.min(200, Number(lastSeq)) }, combinedSignal,
          )
          for (const ev of window.events) {
            if (ev.type !== 'user/message') continue
            const extracted = extractRecallTexts(ctx, ev.data, name)
            if (extracted !== undefined) recordRecallCache(agent.session.id, Number(ev.seq), extracted)
          }
        } catch (readError) {
          ctx.logger.debug('avenlo-memory: sessionQuery recall hydration fallback: %s', readError)
        }
      }
    }
    const cached = sessionRecallTexts.get(agent.session.id)
    if (cached !== undefined && cached.size > 0) {
      for (let idx = nodes.length - 1; idx >= 0 && inspected < 64; idx -= 1) {
        const cachedTexts = nodes[idx] === undefined ? undefined : cached.get(Number(nodes[idx]))
        if (cachedTexts === undefined) continue
        inspected += 1; for (const item of cachedTexts) texts.add(item)
      }
    }
    for (let idx = messages.length - 1; idx >= 0 && inspected < 64; idx -= 1) {
      const message = messages[idx]
      const extracted = message === undefined ? undefined : extractRecallTexts(ctx, message, name)
      if (extracted === undefined) continue
      inspected += 1; for (const item of extracted) texts.add(item)
    }
    return texts
  }

  const handleSubagentPreStep = (agent: Agent, decision: Extract<PreStepDecision, { kind: 'enter' }>, subProj: SubagentProjection) => {
    const extraBlocks: string[] = []
    if (!subProj.snapshotInjected) {
      subProj.snapshotInjected = true
      if (agent.session.inheritedEventCount === 0) {
        try {
          const rootView = store.applySessionPolicyToView(memoryView(ctx, subProj.rootSessionId))
          if (rootView.lens !== 'incognito') {
            const snap = renderSubagentWorkspaceSnapshot(store, rootView, 2048)
            if (snap.text.length > 0) {
              for (const id of snap.projectedIds) subProj.projectedIds.add(id)
              extraBlocks.push(snap.text)
            }
          }
        } catch (error) {
          ctx.logger.debug('avenlo-memory: subagent workspace snapshot skipped: %s', error)
        }
      }
    }
    if (subProj.invalidatedIds.size > 0) {
      const revoked = [...subProj.invalidatedIds]
      subProj.invalidatedIds.clear(); subProj.revokedByForget.clear()
      extraBlocks.push(`<memory_invalidation>\n以下先前参考的工作区记忆已被用户撤销或更改，请勿继续作为约束依据：${revoked.join(', ')}\n</memory_invalidation>`)
    }
    if (extraBlocks.length === 0) return decision
    return {
      ...decision,
      messages: [...decision.messages, createUserMessage({
        content: [{ type: 'text', text: extraBlocks.join('\n') }],
        source: { kind: name, form: 'notice', summary: 'subagent workspace memory snapshot' },
      })],
    }
  }

  ctx.on('agent/pre-step', async ({ agent, messages, signal }, next): Promise<PreStepDecision> => {
    const decision = await next()
    if (decision.kind !== 'enter' || signal.aborted || lifetime.signal.aborted) return decision
    const subProj = subagentProjections.get(agent)
    if (subProj !== undefined) return handleSubagentPreStep(agent, decision, subProj)
    if (!isLiveNonSubagentRoot(ctx.get('agents'), agent)) return decision

    syncRegisteredWorkspaceAnchors()
    const syncedOnEntry = await store.syncIfStaleOnDisk({ readOnly: true }).then(
      () => true,
      (error: unknown) => {
        if (!signal.aborted && !lifetime.signal.aborted && !isAbortError(error)) {
          ctx.logger.debug('avenlo-memory: pre-step disk sync probe skipped: %s', error)
        }
        return false
      },
    )
    const visibleSeqs = getVisibleSeqs(agent.session)
    const view = store.applySessionPolicyToView(memoryView(ctx, agent.session.id))
    const currentLens: SessionMemoryLens = view.lens ?? 'full'
    const maxRecentBytes = config.maxRecentBytes ?? 4096

    let latestUserText = ''
    let latestUserMsgId: string | undefined
    const priorUserTexts: string[] = []
    for (let idx = messages.length - 1; idx >= 0; idx -= 1) {
      const message = messages[idx] as TextMessageLike | undefined
      if (message === undefined || isSkydiveContinuation(message.source)) continue
      const srcKind = message.source.kind, msgId = readMessageId(message.id)
      const extracted = srcKind === 'avenlo-voice' && msgId !== undefined
        ? (() => {
          const asr = ctx.get('avenloVoicePresence')?.verifiedAsrTextForMessage?.(agent.session.id, msgId)?.trim()
          return asr && asr.length > 0 ? asr : undefined
        })()
        : (srcKind === 'user' || srcKind === 'avenlo-pet') && !('principal' in message.source && message.source.principal !== undefined)
          ? joinNonCompanionText(message.content)
          : undefined
      if (extracted === undefined) continue
      if (latestUserText.length === 0) {
        latestUserText = extracted
        latestUserMsgId = msgId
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
      && rawRootProj.maxRecentBytes === maxRecentBytes ? rawRootProj : undefined
    pendingRootDeltaCommits.delete(agent.session.id)

    let policyBlock = ''
    if (rootProj !== undefined && rootProj.announcedLens !== currentLens && (rootProj.baselineCommitted || rootProj.announcedLens === 'incognito')) {
      rootProj.announcedLens = currentLens
      policyBlock = LENS_POLICY_BLOCKS[currentLens]
    }
    const deltaState = rootProj === undefined || currentLens === 'incognito'
      ? {
        invalidationBlock: '', coreUpdateBlock: '',
        effectiveDeliveredIds: new Set<MemoryId>(), effectiveTruncatedIds: new Set<MemoryId>(),
        pendingRemovedIds: [] as MemoryId[], pendingClearedInvalidationIds: [] as MemoryId[],
        pendingAddedEntries: [],
      }
      : buildRootCorePreStepDeltas({
        store, sessionId: agent.session.id, visibleSeqs, view, maxRecentBytes, latestUserText,
        rootProj, maxInvalidationDelta: MAX_INVALIDATION_DELTA, maxCoreUpdateDelta: MAX_CORE_UPDATE_DELTA,
      })
    const {
      invalidationBlock, coreUpdateBlock, effectiveDeliveredIds, effectiveTruncatedIds,
      pendingRemovedIds, pendingClearedInvalidationIds, pendingAddedEntries,
    } = deltaState

    let studyDue = '', v3Block = '', topRecalledScore: number | undefined
    let recallExecuted = false, rawRecalledBlock = ''
    let rawRecalledIds: readonly MemoryId[] = []
    const combinedSignal = AbortSignal.any([signal, lifetime.signal])
    if (shouldRunPreStepRecall(currentLens, latestUserText)) {
      const recallQuery = priorUserTexts.length > 0 && latestUserText.length < 180
        ? `${latestUserText} ${priorUserTexts.reverse().join(' ')}`.slice(0, 400) : latestUserText
      const recentRecalled = await extractRecentlyRecalledTexts(agent, messages, combinedSignal)
      const recallLimit = store.getHarnessKnobs(inferRecallQueryDomain(recallQuery)).recommendedLimit
      const nonTruncatedDelivered = new Set<MemoryId>()
      for (const id of effectiveDeliveredIds) if (!effectiveTruncatedIds.has(id)) nonTruncatedDelivered.add(id)
      if (view.mutedIds !== undefined) for (const mutedId of view.mutedIds) nonTruncatedDelivered.add(mutedId)
      const recalledOutcome = await store.renderRecalledContextAsyncDetailed(
        agent.session.id, visibleSeqs, recallQuery, view, undefined, recallLimit, maxRecentBytes, combinedSignal,
        recentRecalled.size === 0 ? undefined : recentRecalled,
        rootProj?.baselineCommitted === true || nonTruncatedDelivered.size > 0 ? nonTruncatedDelivered : undefined,
        syncedOnEntry ? { skipSyncProbe: true } : undefined,
      )
      recallExecuted = true
      rawRecalledBlock = recalledOutcome.text
      rawRecalledIds = recalledOutcome.ids
      topRecalledScore = rawRecalledIds.length > 0 ? recalledOutcome.topScore : undefined
      studyDue = (isStudyMemoryText(latestUserText) || /复习|复测|抽查|学习进度|薄弱|错题|测验|背诵/u.test(latestUserText))
        ? store.renderDueStudyContext(view, 3) : ''

      const directHits = rawRecalledIds.map(id => store.get(id, view)).filter((rec): rec is MemoryRecord => rec !== undefined)
      const gateHits = directHits.length > 0
        ? directHits
        : matchDeliveredCoreRecords(store, effectiveDeliveredIds, view, latestUserText, 4)
      const hitContradictions = gateHits.length >= 2 ? detectScopedHitContradictions(gateHits) : []
      const workspaceName = resolvePreStepWorkspaceName(store, view)
      const turnId = resolvePreStepTurnId(latestUserMsgId, turnAdoptionSignals.get(agent.session.id)?.turn)
      const minHitScore = topRecalledScore === undefined ? undefined : 0.05
      const v3Enrichment = await store.v3.buildPreStepEnrichment({
        userText: latestUserText, hits: gateHits, contradictions: hitContradictions,
        readOnly: isAgentInReadOnlyPlanMode(ctx, agent), sessionId: String(agent.session.id), view,
        ...pickDefined({ topHitScore: topRecalledScore, minHitScore, turnId, workspaceName }),
        ...(view.workspaceId !== undefined ? { workspaceId: String(view.workspaceId), scope: { kind: 'workspace' as const, workspaceId: view.workspaceId } } : { scope: { kind: 'session' as const, sessionId: agent.session.id } }),
      })
      v3Block = v3Enrichment.block
      if (v3Enrichment.epistemic.status === 'LOW_EVIDENCE_ABSTAIN' || v3Enrichment.epistemic.status === 'FORGOTTEN_TOMBSTONE') {
        rawRecalledBlock = ''
        rawRecalledIds = []
      }
    }
    const budgeted = budgetDynamicPreStepBlocks<MemoryId>({
      coreUpdateBlock,
      recalledBlock: rawRecalledBlock,
      recalledIds: rawRecalledIds,
      studyDueBlock: studyDue,
      v3Block,
    })
    if (recallExecuted) {
      const actualKeptIds = budgeted.recalledBlock.length === 0 ? [] : budgeted.keptRecalledIds
      if (budgeted.recalledBlock.length === 0) {
        lastZeroHitPreRecall.set(agent.session.id, { query: latestUserText, at: Date.now() })
      } else {
        lastZeroHitPreRecall.delete(agent.session.id)
        if (actualKeptIds.length > 0) {
          if (rootProj !== undefined) for (const id of actualKeptIds) rootProj.deliveredRecalledIds.add(id)
          recordSessionSearchHits(agent.session.id, actualKeptIds)
          touchLruMap(pendingTurnRecalledIdsBySession, agent.session.id, actualKeptIds.slice(0, 5), 256)
          const readOnlyStep = isAgentInReadOnlyPlanMode(ctx, agent)
          if (!readOnlyStep) addHelpfulCandidates(agent.session.id, actualKeptIds)
          schedulePreStepUsagePromotion({
            ctx, store, ids: actualKeptIds, view, signal: combinedSignal, readOnly: readOnlyStep,
            skipShortTermPromotion: true, trackInFlight,
          })
        }
      }
    }

    const injectedText = [
      policyBlock,
      invalidationBlock,
      budgeted.coreUpdateBlock,
      budgeted.recalledBlock,
      budgeted.studyDueBlock,
      budgeted.v3Block,
    ].filter(Boolean).join('\n')
    if (injectedText.length === 0) return decision
    const injectedMessage = createUserMessage({
      content: [{ type: 'text', text: injectedText }],
      source: budgeted.recalledBlock.length > 0
        ? { kind: name, form: 'recall' } : { kind: name, form: 'notice', summary: 'root core memory delta' },
    })
    const hasPendingRootDelta = pendingRemovedIds.length > 0
      || pendingClearedInvalidationIds.length > 0
      || pendingAddedEntries.length > 0
    if (rootProj !== undefined && hasPendingRootDelta) {
      pendingRootDeltaCommits.set(agent.session.id, {
        messageId: injectedMessage.id, replaceGeneration: rootProj.replaceGeneration,
        workspaceId: rootProj.workspaceId, maxRecentBytes: rootProj.maxRecentBytes,
        removedIds: pendingRemovedIds, clearedInvalidationIds: pendingClearedInvalidationIds,
        addedEntries: pendingAddedEntries,
      })
    }
    const skillStartIdx = decision.messages.findIndex(m => (m.source.kind as string) === 'skill-invocation')
    return {
      ...decision,
      messages: skillStartIdx === -1
        ? [...decision.messages, injectedMessage]
        : [...decision.messages.slice(0, skillStartIdx), injectedMessage, ...decision.messages.slice(skillStartIdx)],
    }
  })

  const report = (error: unknown) => { ctx.logger.warn(`avenlo-memory: 近期写入失败，未重做业务：${errorMessage(error)}`) }
  const stagedPedagogyDraftKeysBySession = new Map<SessionId, Set<string>>()
  const appliedPedagogyEventKeysBySession = new Map<SessionId, Set<string>>()
  const pedagogyAbortBySession = new Map<SessionId, AbortController>()
  const autonomousRecoveryDraftsBySession = new Map<SessionId, number>()
  const autonomousRecoveryQueueBySession = new Map<SessionId, Promise<void>>()
  const autonomousRecoveryAbortBySession = new Map<SessionId, AbortController>()
  const sessionCollections: { clear(): void; delete(id: SessionId): unknown }[] = [
    liveObservedEvents, overflowedObservedSessions, pendingShadows, sessionRecallTexts, hydratedRecallSessions,
    rootCoreProjections, pendingRootDeltaCommits, lastZeroHitPreRecall, recentSearchHitsBySession,
    lastTurnRecalledIdsBySession, pendingTurnRecalledIdsBySession, turnHelpfulCandidates, turnAdoptionSignals,
    taintedSessions, stagedPedagogyDraftKeysBySession, appliedPedagogyEventKeysBySession,
    autonomousRecoveryDraftsBySession, autonomousRecoveryQueueBySession,
  ]
  const acquireSessionGuard = (controllers: Map<SessionId, AbortController>, sessionId: SessionId, guardErrorPrefix: string) => {
    let ctrl = controllers.get(sessionId)
    if (ctrl === undefined || ctrl.signal.aborted) { ctrl = new AbortController(); controllers.set(sessionId, ctrl) }
    const guardAbort = ctrl
    const combinedSignal = AbortSignal.any([lifetime.signal, guardAbort.signal])
    const assertLive = (): void => {
      if (lifetime.signal.aborted || guardAbort.signal.aborted) throw new Error(`${guardErrorPrefix} (session closed)`)
      const liveRootNow = findLiveRoot(ctx, sessionId)
      if (liveRootNow === undefined || isAgentInReadOnlyPlanMode(ctx, liveRootNow) || taintedSessions.has(sessionId)) {
        throw new Error(`${guardErrorPrefix} (live guard)`)
      }
    }
    return { combinedSignal, assertLive }
  }
  const abortAllControllers = (controllers: Map<SessionId, AbortController>, reason: string): void => {
    for (const ctrl of controllers.values()) ctrl.abort(new Error(reason))
    controllers.clear()
  }
  lifecycle.abortSessionControllers = () => {
    abortAllControllers(pedagogyAbortBySession, 'memory plugin disposed')
    abortAllControllers(autonomousRecoveryAbortBySession, 'memory plugin disposed')
  }
  lifecycle.clearPluginState = () => {
    for (const c of sessionCollections) c.clear()
    cachedDigests.clear(); digestSubscribers.clear(); causalTracker.clear(); pendingMutatingToolCalls.clear()
    pendingToolCues.clear(); trustedRelayMsgIds.clear(); subagentProjections.clear(); anchoredWorkspacePaths.clear()
  }

  ctx.on('avenlo/pedagogy-transfer-check', (rawPayload) => {
    if (lifetime.signal.aborted) return
    const parsed = parsePedagogyTransferCheckPayload(rawPayload)
    if (parsed === undefined) return
    const liveRoot = findLiveRoot(ctx, parsed.sessionId)
    if (liveRoot === undefined || isAgentInReadOnlyPlanMode(ctx, liveRoot) || taintedSessions.has(parsed.sessionId)) return
    let view: ReturnType<typeof memoryView>
    try { view = memoryView(ctx, parsed.sessionId) } catch (error) {
      ctx.logger.debug('avenlo-memory: pedagogy transfer view unavailable (%s): %s', parsed.sessionId, error); return
    }
    const suppressionKey = computePedagogySuppressionKey(parsed, view)
    const eventDedupeKey = `${suppressionKey}|${parsed.verifiedAt}|${parsed.outcome}`
    const sessionDraftKeys = stagedPedagogyDraftKeysBySession.get(parsed.sessionId) ?? new Set<string>()
    const sessionEventKeys = appliedPedagogyEventKeysBySession.get(parsed.sessionId) ?? new Set<string>()
    if (sessionEventKeys.has(eventDedupeKey)) return
    touchLruSet(sessionEventKeys, eventDedupeKey, 256)
    appliedPedagogyEventKeysBySession.set(parsed.sessionId, sessionEventKeys)
    stagedPedagogyDraftKeysBySession.set(parsed.sessionId, sessionDraftKeys)
    const guardErrorPrefix = 'memory: pedagogy staging aborted'
    const { combinedSignal, assertLive } = acquireSessionGuard(pedagogyAbortBySession, parsed.sessionId, guardErrorPrefix)
    void trackInFlight(store.applyPedagogyTransferCheck(
      parsed, view, combinedSignal, assertLive, { allowDraftStaging: !sessionDraftKeys.has(suppressionKey) },
    ).then((outcome) => {
      if (outcome.staged !== undefined) sessionDraftKeys.add(suppressionKey)
      if (outcome.staged === undefined && outcome.reviewed === undefined) { sessionEventKeys.delete(eventDedupeKey); return }
      if (!lifetime.signal.aborted) refreshDigest()
    }, (error: unknown) => {
      sessionEventKeys.delete(eventDedupeKey)
      if (!(combinedSignal.aborted || (error instanceof Error && error.message.startsWith(guardErrorPrefix))) && !lifetime.signal.aborted) {
        report(error)
      }
    }))
  }, { global: true })

  const trySettleSubagentProposals = (rootSessionId: SessionId, excludeAgent?: Agent): void => {
    if (lifetime.signal.aborted || findLiveRoot(ctx, rootSessionId) === undefined) return
    if (store.listPendingSubagentProposals(rootSessionId).length === 0) return
    const agents = ctx.get('agents')
    for (const [candidate, proj] of subagentProjections.entries()) {
      if (candidate !== excludeAgent && proj.rootSessionId === rootSessionId
        && (agents === undefined || agents.get(candidate.id) === candidate) && candidate.status !== 'idle') return
    }
    try {
      void trackInFlight(store.settleSubagentProposals(rootSessionId, memoryView(ctx, rootSessionId), lifetime.signal).catch(report))
    } catch (error) {
      ctx.logger.debug('avenlo-memory: subagent proposal settle view unavailable (%s): %s', rootSessionId, error)
    }
  }

  const scheduleCompactionConsolidation = (sessionId: SessionId, delayMs = COMPACTION_CONSOLIDATE_DEBOUNCE_MS): void => {
    if (lifetime.signal.aborted || !pendingCompactionConsolidations.has(sessionId)) return
    const existing = compactionTimers.get(sessionId)
    if (existing !== undefined) { clearTimeout(existing); compactionTimers.delete(sessionId) }
    const timer = setTimeout(() => {
      if (compactionTimers.get(sessionId) === timer) compactionTimers.delete(sessionId)
      if (!lifetime.signal.aborted) void trackInFlight(runPendingCompactionConsolidation(sessionId))
    }, delayMs)
    timer.unref(); compactionTimers.set(sessionId, timer)
  }

  const runPendingCompactionConsolidation = async (sessionId: SessionId): Promise<void> => {
    const state = pendingCompactionConsolidations.get(sessionId)
    if (lifetime.signal.aborted || state === undefined) return
    const liveRoot = findLiveRoot(ctx, sessionId)
    const voiceBucketSessionId = SessionId(`avenlo-pet:voice:${sessionId}`)
    const hasMainCues = store.listUnconsolidatedCues(sessionId).length > 0
    const hasVoiceCues = store.listUnconsolidatedCues(voiceBucketSessionId).length > 0
    if (liveRoot === undefined || (!hasMainCues && !hasVoiceCues)) {
      clearCompactionConsolidation(sessionId); return
    }
    const retryOrDrop = (): void => {
      if (lifetime.signal.aborted) return
      const nextAttempts = state.attempts + 1
      if (nextAttempts >= MAX_COMPACTION_CONSOLIDATE_ATTEMPTS) { clearCompactionConsolidation(sessionId); return }
      pendingCompactionConsolidations.set(sessionId, { attempts: nextAttempts })
      scheduleCompactionConsolidation(sessionId, COMPACTION_CONSOLIDATE_RETRY_MS)
    }
    if (liveRoot.status === 'running') return
    if (
      liveRoot.inbox.nextTurn.length + liveRoot.inbox.nextStep.length > 0
      || isCompanionSilent(ctx) || ctx.get('avenloVoicePresence')?.hasActiveCall() === true
    ) { retryOrDrop(); return }
    try {
      const targets = [
        ...(hasMainCues ? [sessionId] : []),
        ...(hasVoiceCues ? [voiceBucketSessionId] : []),
      ]
      let shouldRetry = false
      for (const targetId of targets) {
        const result = await trackInFlight(consolidateCues({
          ctx, store, sessionId: targetId, trigger: 'compaction', signal: lifetime.signal,
          observe, recallStrategy: getRecallStrategy(), trackBackgroundTask: trackInFlight,
        }))
        if (result.skippedReason === 'agent-busy' || result.skippedReason === 'in-flight') {
          shouldRetry = true
          break
        }
      }
      if (shouldRetry) retryOrDrop()
      else clearCompactionConsolidation(sessionId)
    } catch (error) {
      clearCompactionConsolidation(sessionId)
      if (!isLifetimeDisposed()) report(error)
    }
  }

  ctx.on('session/created', (session) => {
    if (lifetime.signal.aborted || ctx.get('sessionQuery') !== undefined) return
    if (!liveObservedEvents.has(session.id) && !overflowedObservedSessions.has(session.id)) {
      liveObservedEvents.set(session.id, [])
    }
  }, { global: true })

  ctx.on('session/disposed', (session) => {
    if (lifetime.signal.aborted) return
    for (const c of sessionCollections) c.delete(session.id)
    store.clearSessionPolicy(session.id)
    for (const map of [pedagogyAbortBySession, autonomousRecoveryAbortBySession]) {
      const ctrl = map.get(session.id)
      if (ctrl !== undefined) { ctrl.abort(new Error('session disposed')); map.delete(session.id) }
    }
    clearCompactionConsolidation(session.id); causalTracker.clearSession(session.id)
    const callPrefix = `${session.id}:`
    for (const callKey of [...pendingMutatingToolCalls]) if (callKey.startsWith(callPrefix)) pendingMutatingToolCalls.delete(callKey)
    pendingToolCues.clearSession(session.id)
  }, { global: true })

  const handleUserMessageEvent = (session: Parameters<Parameters<typeof ctx.on<'session/event'>>[1]>[0], event: Extract<SessionEvent, { type: 'user/message' }>) => {
    if (isSkydiveContinuation(event.data.source)) return
    const incomingSourceKind: string = event.data.source.kind
    if (incomingSourceKind === 'runtime-context') {
      const proj = rootCoreProjections.get(session.id)
      if (
        proj !== undefined && !proj.baselineCommitted
        && (proj.frozenCoreText.length === 0 || event.data.content.some(b => b.type === 'text' && b.text.includes(proj.frozenCoreText)))
      ) proj.baselineCommitted = true
    }
    const pendingDelta = pendingRootDeltaCommits.get(session.id)
    if (pendingDelta !== undefined && pendingDelta.messageId === event.data.id) {
      pendingRootDeltaCommits.delete(session.id)
      const proj = rootCoreProjections.get(session.id)
      if (proj !== undefined) applyCommittedRootDelta(proj, pendingDelta)
    }
    if (incomingSourceKind === 'subagent' || incomingSourceKind === 'relay') {
      taintedSessions.add(session.id)
    } else if (incomingSourceKind === 'agent-message') {
      const senderSessionId = 'senderSessionId' in event.data.source && typeof event.data.source.senderSessionId === 'string'
        ? event.data.source.senderSessionId : undefined
      const msgId = readMessageId(event.data.id)
      if (isCleanSameRootAgentMessage(ctx.get('agents'), session.id, senderSessionId, taintedSessions, trustedRelayMsgIds, msgId)) {
        if (msgId !== undefined) touchLruSet(trustedRelayMsgIds, msgId, 512)
      } else {
        taintedSessions.add(session.id)
      }
    }
    const recalledFromEvent = extractRecallTexts(ctx, event.data, name)
    if (recalledFromEvent !== undefined) recordRecallCache(session.id, Number(event.seq), recalledFromEvent)

    const liveRoot = findLiveRoot(ctx, session.id)
    if (liveRoot !== undefined && liveRoot.session.isOwnSeq(event.seq)) {
      let userText: string | undefined, ownerInputText: string | undefined
      const msgId = readMessageId(event.data.id)
      if (incomingSourceKind === 'user'
        && !('principal' in event.data.source && event.data.source.principal !== undefined)
        && !('origin' in event.data.source && event.data.source.origin === 'avenlo-qq-owner')) {
        const joined = joinNonCompanionText(event.data.content)
        if (joined !== undefined) {
          userText = joined
          if (event.data.source.kind === 'user' && isOwnerSource(event.data.source)) {
            ownerInputText = joined
          }
        }
      } else if (incomingSourceKind === 'avenlo-pet' && msgId !== undefined
        && !('principal' in event.data.source && event.data.source.principal !== undefined)) {
        const pet = ctx.get('avenloPetPresence')
        const verifiedPet = pet?.verifiedPetTextForMessage?.(session.id, msgId)?.trim()
        if (verifiedPet !== undefined && verifiedPet.length > 0 && !verifiedPet.startsWith('[avenlo-companion:')) {
          userText = verifiedPet; ownerInputText = verifiedPet
        } else if (pet?.isVerifiedPetMessage?.(session.id, msgId) === true) {
          const joined = joinNonCompanionText(event.data.content)
          if (joined !== undefined) { userText = joined; ownerInputText = joined }
        }
      } else if (incomingSourceKind === 'avenlo-voice' && msgId !== undefined) {
        const verifiedAsr = ctx.get('avenloVoicePresence')?.verifiedAsrTextForMessage?.(session.id, msgId)?.trim()
        userText = verifiedAsr
        if (verifiedAsr !== undefined && verifiedAsr.length > 0) ownerInputText = verifiedAsr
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
      if (userText !== undefined && userText.length > 0 && !isSkydiveCueSession(session.id)) {
        const viewWs = memoryView(ctx, session.id).workspaceId
        void trackInFlight(store.recordUserCue(session.id, event.seq, userText).then((added) => {
          if (added !== undefined && !lifetime.signal.aborted) refreshDigest()
        }, report))
        if (!isAgentInReadOnlyPlanMode(ctx, liveRoot)) {
          const turnId = resolvePreStepTurnId(msgId, turnAdoptionSignals.get(session.id)?.turn)
          void trackInFlight(store.v3.captureUserMessageProspective(
            userText, viewWs ? String(viewWs) : undefined, pickDefined({ turnId }),
          ).catch(report))
        }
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
  }

  const handleTurnEndEvent = (session: Parameters<Parameters<typeof ctx.on<'session/event'>>[1]>[0], event: Extract<SessionEvent, { type: 'turn/end' }>) => {
    const liveRoot = findLiveRoot(ctx, session.id)
    const turnSignal = turnAdoptionSignals.get(session.id)
    turnAdoptionSignals.delete(session.id); pendingToolCues.clearSession(session.id)
    if (liveRoot === undefined) {
      for (const [subAgent, proj] of subagentProjections.entries()) {
        if (subAgent.session.id === session.id) { trySettleSubagentProposals(proj.rootSessionId, subAgent); break }
      }
      return
    }
    const helpfulIds = turnHelpfulCandidates.get(session.id)
    turnHelpfulCandidates.delete(session.id)
    const candidateRecords = (helpfulIds === undefined ? [] : [...helpfulIds].slice(0, 8))
      .map(id => store.get(id)).filter((row): row is NonNullable<typeof row> => row !== undefined)
    const turnNum = event.data.turn
    const assistantParts = turnSignal?.turn === turnNum ? turnSignal.assistantParts : []
    const toolArgParts = turnSignal?.turn === turnNum ? turnSignal.toolArgParts : []
    const assistantJoined = assistantParts.join('\n').trim()
    const isSubstantiveTurn = assistantJoined.length >= 24 || toolArgParts.length > 0
    const readOnly = isAgentInReadOnlyPlanMode(ctx, liveRoot)
    const singleDomain = candidateRecords.length > 0
      && candidateRecords.every(r => r.domain !== undefined && r.domain === candidateRecords[0]?.domain)
      ? candidateRecords[0]?.domain : undefined
    const { adoptedIds, unadoptedIds } = candidateRecords.length === 0
      ? { adoptedIds: [] as MemoryId[], unadoptedIds: [] as MemoryId[] }
      : (isSubstantiveTurn
        ? computeAdoptedMemoryIds(assistantJoined, toolArgParts, candidateRecords)
        : { adoptedIds: candidateRecords.map(r => r.id), unadoptedIds: [] as MemoryId[] })
    const injectedIds = candidateRecords.map(r => r.id)
    const pinnedIds = new Set<MemoryId>(injectedIds.filter(id => store.isPinned(id)))
    const hasTurnToolError = causalTracker.getToolCalls(session.id, turnNum).some(call => call.isError)
    const causalDecision = causalTracker.evaluateTurn({
      sessionId: session.id, turn: turnNum, reasonKind: event.data.reason.kind,
      injectedIds, pinnedIds, adoptedIds, unadoptedIds,
    })
    if (candidateRecords.length > 0) {
      const emitFeedback = (kind: RetrievalFeedbackKind, ids: readonly MemoryId[], allowShortTermPromotion = true): void => {
        settleTurnEndFeedbackAndPromotion({
          ctx, store, kind, ids, domain: singleDomain, readOnly, allowShortTermPromotion, signal: lifetime.signal, trackInFlight,
        })
      }
      if (causalDecision.kind === 'causal_verified_pass') {
        emitFeedback('causal_verified_pass', causalDecision.positiveIds, true); emitFeedback('hit_unadopted', causalDecision.unadoptedIds, false)
      } else if (causalDecision.kind === 'causal_regression') {
        emitFeedback('causal_regression', causalDecision.penalizedIds, false)
      } else if (causalDecision.kind === 'fallback_surface') {
        if (!isSubstantiveTurn) {
          if (!hasTurnToolError && causalDecision.helpfulIds.length > 0) emitFeedback('hit_helpful', injectedIds, false)
        } else {
          emitFeedback('hit_helpful', causalDecision.helpfulIds, true); emitFeedback('hit_unadopted', causalDecision.unadoptedIds, false)
        }
      }
    }
    void trackInFlight(store.pruneRecent().catch(report))
    const pendingRecalled = pendingTurnRecalledIdsBySession.get(session.id)
    pendingTurnRecalledIdsBySession.delete(session.id)
    if (pendingRecalled !== undefined && pendingRecalled.length > 0) {
      touchLruMap(lastTurnRecalledIdsBySession, session.id, pendingRecalled, 256)
    }

    if (
      event.data.reason.kind === 'completed' && !readOnly && !taintedSessions.has(session.id)
      && (autonomousRecoveryDraftsBySession.get(session.id) ?? 0) < MAX_SESSION_AUTONOMOUS_RECOVERY_DRAFTS
    ) {
      let recoveryView: ReturnType<typeof memoryView> | undefined
      try { recoveryView = memoryView(ctx, session.id) } catch (error) {
        ctx.logger.debug('avenlo-memory: autonomous recovery view unavailable (%s): %s', session.id, error)
      }
      if (recoveryView !== undefined) {
        const guardErrorPrefix = 'memory: autonomous recovery staging aborted'
        const { combinedSignal, assertLive } = acquireSessionGuard(autonomousRecoveryAbortBySession, session.id, guardErrorPrefix)
        const turnEndSeq = event.seq, inheritedCount = liveRoot.session.inheritedEventCount, targetView = recoveryView
        const prevQueue = autonomousRecoveryQueueBySession.get(session.id) ?? Promise.resolve()
        const nextTask = trackInFlight(prevQueue.then(async () => {
          if (
            combinedSignal.aborted
            || (autonomousRecoveryDraftsBySession.get(session.id) ?? 0) >= MAX_SESSION_AUTONOMOUS_RECOVERY_DRAFTS
          ) return
          const observation = await observe(session.id, combinedSignal)
          try {
            const ownEvents = observation.events.filter(ev => ev.seq >= inheritedCount)
            const turnStart = ownEvents.find(ev => ev.type === 'turn/start' && ev.data.turn === turnNum && ev.seq < turnEndSeq)
            const currentTurnUserTexts: string[] = []
            if (turnStart !== undefined) {
              for (const ev of ownEvents) {
                if (ev.seq <= turnStart.seq || ev.seq >= turnEndSeq || ev.type !== 'user/message') continue
                const evKind: string = ev.data.source.kind, evMsgId = readMessageId(ev.data.id)
                if (evKind === 'user') {
                  const joined = joinNonCompanionText(ev.data.content)
                  if (joined !== undefined) currentTurnUserTexts.push(joined)
                } else if (evKind === 'avenlo-pet' && evMsgId !== undefined) {
                  const pet = ctx.get('avenloPetPresence')
                  const verifiedPet = pet?.verifiedPetTextForMessage?.(session.id, evMsgId)?.trim()
                  if (verifiedPet !== undefined && verifiedPet.length > 0 && !verifiedPet.startsWith('[avenlo-companion:')) {
                    currentTurnUserTexts.push(verifiedPet)
                  } else if (pet?.isVerifiedPetMessage?.(session.id, evMsgId) === true) {
                    const joined = joinNonCompanionText(ev.data.content)
                    if (joined !== undefined) currentTurnUserTexts.push(joined)
                  }
                } else if (evKind === 'avenlo-voice' && evMsgId !== undefined) {
                  const verifiedAsr = ctx.get('avenloVoicePresence')?.verifiedAsrTextForMessage?.(session.id, evMsgId)?.trim()
                  if (verifiedAsr !== undefined && verifiedAsr.length > 0) currentTurnUserTexts.push(verifiedAsr)
                }
              }
            }
            const candidates = experienceCandidates(
              observation.events, inheritedCount, 20,
              (sid, msgId) => ctx.get('avenloPetPresence')?.isVerifiedPetMessage?.(sid, msgId) === true, session.id,
            ).filter(c => c.seqs[2] === turnEndSeq && c.recoveredFromTools !== undefined && c.recoveredFromTools.length > 0)
            for (const candidate of candidates) {
              const currentCount = autonomousRecoveryDraftsBySession.get(session.id) ?? 0
              if (currentCount >= MAX_SESSION_AUTONOMOUS_RECOVERY_DRAFTS) break
              const staged = await store.stageAutonomousRecoveryDraft(
                { candidate, userTexts: currentTurnUserTexts }, targetView, combinedSignal, assertLive,
              )
              if (staged === undefined) continue
              autonomousRecoveryDraftsBySession.set(session.id, currentCount + 1)
              if (!lifetime.signal.aborted) refreshDigest()
            }
          } finally { observation[Symbol.dispose]() }
        }).catch((error: unknown) => {
          const msg = errorMessage(error)
          const skip = combinedSignal.aborted || msg.startsWith(guardErrorPrefix) || msg.includes('拒绝保存密钥')
            || msg.includes('用户要求取消或不要记') || msg.includes('来源记录不完整') || msg.includes('当前会话不可观察')
          if (!skip && !lifetime.signal.aborted) report(error)
        }))
        autonomousRecoveryQueueBySession.set(session.id, nextTask.then(() => {}, (error: unknown) => {
          if (!combinedSignal.aborted) ctx.logger.debug('avenlo-memory: autonomous recovery queue settled with error: %s', error)
        }))
      }
    }
    scheduleVectorWarmup(); scheduleModelIndexWarmup()
    if (pendingCompactionConsolidations.has(session.id)) {
      pendingCompactionConsolidations.set(session.id, { attempts: 0 }); scheduleCompactionConsolidation(session.id)
    }
  }

  ctx.on('session/event', (session, event) => {
    if (lifetime.signal.aborted) return
    if (ctx.get('sessionQuery') !== undefined) {
      if (liveObservedEvents.size > 0 || overflowedObservedSessions.size > 0) {
        liveObservedEvents.clear(); overflowedObservedSessions.clear()
      }
    } else if (!overflowedObservedSessions.has(session.id)) {
      const observed = liveObservedEvents.get(session.id)
      if (observed === undefined) liveObservedEvents.set(session.id, [event])
      else if (observed.length >= MAX_FALLBACK_OBSERVED_EVENTS) {
        overflowedObservedSessions.add(session.id); liveObservedEvents.delete(session.id)
      } else observed.push(event)
    }

    if (event.type === 'compaction/summary') {
      const pending = pendingShadows.get(session.id) ?? new Set<number>()
      for (const seq of event.data.shadowedSeqs) pending.add(seq)
      pendingShadows.set(session.id, pending)
      if (findLiveRoot(ctx, session.id) !== undefined) {
        void trackInFlight(store.noteCompactionCueSummary(session.id, event.data.shadowedSeqs).catch(report))
        pendingCompactionConsolidations.set(session.id, { attempts: 0 })
      }
    } else if (event.type === 'user/message') {
      handleUserMessageEvent(session, event)
    } else if (event.type === 'assistant/message') {
      const turnNum = event.data.turn
      let signal = turnAdoptionSignals.get(session.id)
      if (signal === undefined || signal.turn !== turnNum) {
        signal = { turn: turnNum, assistantParts: [], toolArgParts: [] }; turnAdoptionSignals.set(session.id, signal)
      }
      for (const blk of event.data.message.content) {
        if (blk.type === 'text' && blk.text.trim().length > 0) signal.assistantParts.push(blk.text)
        else if (blk.type === 'tool-call' && blk.arguments.length > 0 && !signal.toolArgParts.includes(blk.arguments)) {
          signal.toolArgParts.push(blk.arguments)
        }
      }
    } else if (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start' || event.type === 'tool/ptc-dispatch') {
      causalTracker.observeSessionEvent(session.id, event)
      const callKey = event.type === 'tool/call' ? `${session.id}:${event.data.callId}` : `${session.id}:${event.data.subCallId}`
      if (MUTATING_WORKSPACE_TOOL_RE.test(event.data.name)) {
        if (event.type === 'tool/ptc-dispatch') {
          pendingMutatingToolCalls.delete(callKey); invalidateLivenessForSession(session.id)
        } else touchLruSet(pendingMutatingToolCalls, callKey, 512)
      } else if (event.type === 'tool/ptc-dispatch' && pendingMutatingToolCalls.delete(callKey)) {
        invalidateLivenessForSession(session.id)
      }
      if (event.type === 'tool/call' && event.data.arguments.length > 0) {
        let sig = turnAdoptionSignals.get(session.id)
        if (sig === undefined || sig.turn !== event.data.turn) {
          sig = { turn: event.data.turn, assistantParts: [], toolArgParts: [] }; turnAdoptionSignals.set(session.id, sig)
        }
        if (!sig.toolArgParts.includes(event.data.arguments)) sig.toolArgParts.push(event.data.arguments)
      }
      if (EXTERNAL_TAINT_TOOL_RE.test(event.data.name)) taintedSessions.add(session.id)
      const isOwnSeq = (seq: SessionSeq) => findLiveRoot(ctx, session.id)?.session.isOwnSeq(seq) === true
      const settledCue = pendingToolCues.observeToolEvent(session.id, event, isOwnSeq)
      if (settledCue !== undefined && !isSkydiveCueSession(session.id)) {
        void trackInFlight(store.recordToolCue(session.id, settledCue.seq, settledCue.name, settledCue.args).catch(report))
      }
    } else if (event.type === 'tool/result') {
      causalTracker.observeSessionEvent(session.id, event)
      if (pendingMutatingToolCalls.delete(`${session.id}:${event.data.message.toolCallId}`)) invalidateLivenessForSession(session.id)
      const isOwnSeq = (seq: SessionSeq) => findLiveRoot(ctx, session.id)?.session.isOwnSeq(seq) === true
      const settledCue = pendingToolCues.observeToolEvent(session.id, event, isOwnSeq)
      if (settledCue !== undefined && !isSkydiveCueSession(session.id)) {
        void trackInFlight(store.recordToolCue(session.id, settledCue.seq, settledCue.name, settledCue.args).catch(report))
      }
    } else if (event.type === 'turn/start') {
      causalTracker.observeSessionEvent(session.id, event)
      turnAdoptionSignals.set(session.id, { turn: event.data.turn, assistantParts: [], toolArgParts: [] })
      if (modelIndexWarmupCtrl !== undefined && findLiveRoot(ctx, session.id) !== undefined) {
        modelIndexWarmupCtrl.abort(new Error('preempted by active turn')); modelIndexWarmupCtrl = undefined
      }
    } else if (event.type === 'turn/end') {
      handleTurnEndEvent(session, event)
    } else if (event.type === 'compaction/end') {
      pendingShadows.delete(session.id)
      if (pendingCompactionConsolidations.has(session.id)) scheduleCompactionConsolidation(session.id)
    }
  }, { global: true })

  await ctx.inject(['agents', 'tools'], (scope) => {
    const installed = new Map<Agent, () => void>()
    const disposeGuard = typeof scope.tools.guard === 'function'
      ? scope.tools.guard((exec, def) => {
        const proj = exec.agent === undefined ? undefined : subagentProjections.get(exec.agent)
        if (proj === undefined) return undefined
        if (proj.revokedByForget.size > 0 && def?.planAccess !== 'read') {
          return 'memory: 主会话已遗忘先前投影的记忆，请等待下一步失效通知同步后再执行写入或外部操作。'
        }
        if (proj.inheritedPrivacy && def !== undefined
          && (EXTERNAL_TAINT_TOOL_RE.test(def.name) || SHELL_EXEC_TOOL_RE.test(def.name) || CODE_EXEC_EXFIL_TOOL_RE.test(def.name))) {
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
          getRecallStrategy, readBailianKey,
          onSearchExecuted: ({ sessionId, hitCount, readOnly, domain, recordIds }) => {
            if (recordIds.length > 0) {
              const proj = rootCoreProjections.get(sessionId)
              if (proj !== undefined) for (const id of recordIds) proj.deliveredRecalledIds.add(id)
            }
            if (readOnly || hitCount <= 0) return
            recordSessionSearchHits(sessionId, recordIds)
            const missed = lastZeroHitPreRecall.get(sessionId)
            if (missed !== undefined && Date.now() - missed.at <= 120_000) {
              lastZeroHitPreRecall.delete(sessionId)
              store.recordRetrievalFeedback({ kind: 'miss_followup_search', ...pickDefined({ domain }), recordIds })
            } else addHelpfulCandidates(sessionId, recordIds)
          },
        })
        const disposeExperience = registerExperienceTools(agent, store, host, lifetime.signal, observe)
        installed.set(agent, () => { disposeExperience(); disposeMemory() })
        return
      }
      const rootSessionId = resolveRootSessionId(scope.agents, agent)
      if (rootSessionId !== undefined) {
        const disposePropose = registerSubagentMemoryProposeTool(
          agent, rootSessionId, store, lifetime.signal, taintedSessions, trustedRelayMsgIds,
        )
        const seededProjectedIds = new Set<MemoryId>()
        const inheritedPrivacy = seedForkSubagentPrivacy(
          ctx, store, rootSessionId, rootCoreProjections, agent.session.inheritedEventCount, seededProjectedIds,
        )
        subagentProjections.set(agent, {
          rootSessionId, snapshotInjected: false, projectedIds: seededProjectedIds,
          invalidatedIds: new Set(), revokedByForget: new Set(), inheritedPrivacy,
        })
        installed.set(agent, () => {
          disposePropose(); subagentProjections.delete(agent); trySettleSubagentProposals(rootSessionId)
        })
      }
    }
    for (const agent of scope.agents.list()) install(agent)
    scope.on('agent/created', ({ agent }) => { install(agent) })
    scope.on('agent/status', ({ agent, status }) => {
      if (status !== 'idle') return
      const proj = subagentProjections.get(agent)
      if (proj !== undefined) trySettleSubagentProposals(proj.rootSessionId, agent)
    })
    scope.on('agent/disposed', ({ agent }) => { installed.get(agent)?.(); installed.delete(agent) })
    scope.effect(() => () => {
      disposeGuard()
      for (const dispose of installed.values()) dispose()
      installed.clear(); subagentProjections.clear()
    })
  })
  // 注册在 apply() 末尾：Cordis 卸载按 LIFO 逆序执行，确保按四段式收口：
  // ① abort lifetime/timers -> ② 排空 inFlightTasks -> ③ flush/idle -> ④ store.close()
  ctx.effect(() => () => runOrderedTeardown())
}
