/** 记忆上下文投影、稳定态缓存键装配与混合预召回预算编排协调器。 */

import type { SessionId } from '@deepseek-ai/dsh-session'
import { classifyTurnCompartment } from './confirmation-policy.ts'
import type { MemoryDocument, RecentDocument } from './durable.ts'
import type { ResolvedMemoryEmbedding } from './embedding.ts'
import { pickDefined } from './internal-helpers.ts'
import type { MemoryPreferencesDocument } from './preferences.ts'
import type { MemoryRuntimeDb } from './runtime-db.ts'
import type { ActiveSlotProfile } from './slot-firewall.ts'
import {
  extractCoreMemoryTexts,
  findActiveReplacementInRecords,
  renderCoreContextFromRecords,
  renderRecentContext,
  renderTurnContextWithBudget,
  type RecalledContextResult,
} from './store-context.ts'
import type { WorkspaceLivenessCoordinator } from './store-policy.ts'
import type { MemoryRecallEngine } from './store-recall.ts'
import type { MemoryUsageTracker } from './store-usage.ts'
import type {
  MemoryCategory,
  MemoryDomain,
  MemoryId,
  MemoryRecallOutcome,
  MemoryRecallStrategy,
  MemoryRecord,
  MemoryScope,
  MemoryView,
  RecentNote,
} from './types.ts'
import { isRecordValidAtTime } from './validity.ts'

/** `renderRecalledContextAsyncDetailed` 可选控制项。 */
export interface RenderRecalledAsyncOptions {
  readonly skipSyncProbe?: boolean
  readonly recallStrategy?: MemoryRecallStrategy
  readonly latestUserText?: string
}

/** 上下文投影与预算编排共享依赖切片。 */
export interface StoreContextDeps {
  readonly memories: MemoryDocument
  readonly recent: RecentDocument
  readonly preferences: MemoryPreferencesDocument
  readonly contentGeneration: number
  readonly stableContextGeneration: number
  readonly prefsGeneration: number
  readonly maxBytes: number
  readonly boundNotes: (notes: readonly RecentNote[]) => RecentNote[]
  readonly recallEngine: MemoryRecallEngine
  readonly usageTracker: MemoryUsageTracker
  readonly runtimeDb: MemoryRuntimeDb
  readonly liveness: WorkspaceLivenessCoordinator
  readonly resolveView: (view: MemoryView) => MemoryView
  readonly resolveEmbedding: () => ResolvedMemoryEmbedding
  readonly getRecallStrategy?: () => MemoryRecallStrategy
  readonly onDebugLog?: ((message: string, ...args: unknown[]) => void) | undefined
  readonly recallReadOnly: (
    query: string,
    resolvedView: MemoryView,
    limit: number,
    signal: AbortSignal,
    skipSyncProbe?: boolean,
    recallStrategy?: MemoryRecallStrategy,
  ) => Promise<MemoryRecallOutcome>
}

/** 统一编排 `<recent_memory>`、`<core_memory>`、稳定态快照与 `<recalled_memory>` 预召回上下文的内部协调器。 */
export class StoreContextCoordinator {
  constructor(private readonly getDeps: () => StoreContextDeps) {}

  private prepareViewState(deps: StoreContextDeps, view: MemoryView, query: string | undefined, includeKeys: boolean, nowMs?: number) {
    const resolvedView = deps.resolveView(view)
    const snap = deps.recallEngine.getEffectiveViewSnapshot(deps.memories, resolvedView)
    const effective = nowMs !== undefined && snap.hasTemporalBounds
      ? snap.records.filter(item => isRecordValidAtTime(item, nowMs))
      : snap.records
    const slotAndDrift = deps.liveness.computeViewSlotAndDriftState({
      resolvedView,
      approved: effective,
      includeKeys,
      ...pickDefined({ query }),
    })
    return { resolvedView, snap, effective, slotAndDrift }
  }

  private renderCoreWith(
    deps: StoreContextDeps,
    sessionId: SessionId,
    visible: ReadonlySet<number>,
    resolvedView: MemoryView,
    maxBytes?: number,
    precomputed?: {
      readonly approvedRecords?: readonly MemoryRecord[]
      readonly isCodeDrifted?: (record: MemoryRecord) => boolean
      readonly activeSlotProfile?: ActiveSlotProfile
    },
  ): { readonly text: string; readonly ids: ReadonlySet<MemoryId> } {
    return renderCoreContextFromRecords({
      approvedRecords: precomputed?.approvedRecords ?? deps.recallEngine.getEffectiveViewSnapshot(deps.memories, resolvedView).records,
      preferences: deps.preferences.items,
      maxBytesCap: deps.maxBytes,
      sessionId,
      visible,
      utilityScoreOf: id => deps.usageTracker.utilityScoreOf(id),
      beliefOf: record => deps.usageTracker.effectiveBeliefOf(record),
      ...pickDefined({
        isCodeDrifted: precomputed?.isCodeDrifted,
        activeSlotProfile: precomputed?.activeSlotProfile,
        maxBytes,
      }),
    })
  }

  private buildStableCacheArgs(
    deps: StoreContextDeps,
    sessionId: SessionId,
    visible: ReadonlySet<number>,
    view: MemoryView,
    maxBytes: number,
  ) {
    const resolvedView = deps.resolveView(view)
    const approvedRecords = deps.recallEngine.getEffectiveViewSnapshot(deps.memories, resolvedView).records
    const slotAndDrift = deps.liveness.computeViewSlotAndDriftState({
      resolvedView,
      approved: approvedRecords,
    })
    const approvedById = new Map(approvedRecords.map(record => [record.id, record]))
    return {
      memories: deps.memories,
      recent: deps.recent,
      stableContextGeneration: deps.stableContextGeneration,
      prefsGeneration: deps.prefsGeneration,
      sessionId,
      visible,
      resolvedView,
      maxBytes,
      slotProfileKey: slotAndDrift.slotProfileKey,
      codeDriftKey: slotAndDrift.codeDriftKey,
      renderCore: (budget?: number) => this.renderCoreWith(deps, sessionId, visible, resolvedView, budget, {
        approvedRecords,
        isCodeDrifted: slotAndDrift.isCodeDrifted,
        activeSlotProfile: slotAndDrift.activeSlotProfile,
      }),
      coreExcludeTextsOf: (core: { readonly text: string; readonly ids: ReadonlySet<MemoryId> }): ReadonlySet<string> | undefined => {
        const texts = extractCoreMemoryTexts(core.text)
        for (const id of core.ids) {
          const row = approvedById.get(id)
          if (row !== undefined && row.text.trim().length > 0) texts.add(row.text.trim())
        }
        return texts.size > 0 ? texts : undefined
      },
      renderRecent: (budget?: number, excludeTexts?: ReadonlySet<string>) =>
        this.renderRecent(sessionId, visible, resolvedView, budget, undefined, excludeTexts),
    }
  }

  private buildRelevantArgs(
    deps: StoreContextDeps,
    params: {
      readonly sessionId: SessionId
      readonly visible: ReadonlySet<number>
      readonly query: string
      readonly resolvedView: MemoryView
      readonly excludeIds: ReadonlySet<MemoryId>
      readonly maxBytes?: number
      readonly limit: number
      readonly excludeTexts?: ReadonlySet<string>
      readonly effective: readonly MemoryRecord[]
      readonly hasTemporalBounds: boolean
      readonly byId: ReadonlyMap<MemoryId, MemoryRecord>
      readonly visibleIdSet: ReadonlySet<string>
      readonly nowMs: number
      readonly isCodeDrifted: (record: MemoryRecord) => boolean
      readonly activeSlotProfile: ActiveSlotProfile
      readonly compartmentQuery?: string
    },
  ) {
    const compartmentText = params.compartmentQuery !== undefined && params.compartmentQuery.trim().length > 0
      ? params.compartmentQuery
      : params.query
    return {
      memories: deps.memories,
      preferencesDoc: deps.preferences,
      contentGeneration: deps.contentGeneration,
      prefsGeneration: deps.prefsGeneration,
      maxBytesCap: deps.maxBytes,
      sessionId: params.sessionId,
      visible: params.visible,
      query: params.query,
      resolvedView: params.resolvedView,
      excludeIds: params.excludeIds,
      limit: params.limit,
      usageTracker: deps.usageTracker,
      runtimeDb: deps.runtimeDb,
      isCodeDrifted: params.isCodeDrifted,
      activeSlotProfile: params.activeSlotProfile,
      turnCompartment: classifyTurnCompartment(compartmentText, { hasWorkspace: params.resolvedView.workspaceId !== undefined }),
      effective: params.effective,
      nowMs: params.nowMs,
      ...pickDefined({
        maxBytes: params.maxBytes,
        excludeTexts: params.excludeTexts,
        effectiveById: params.hasTemporalBounds ? undefined : params.byId,
        visibleIdSet: params.hasTemporalBounds ? undefined : params.visibleIdSet,
      }),
    }
  }

  renderRecent(
    sessionId: SessionId,
    visible: ReadonlySet<number>,
    view: MemoryView,
    maxBytes?: number,
    excludeDomains?: readonly MemoryDomain[],
    excludeTexts?: ReadonlySet<string>,
  ): string {
    const deps = this.getDeps()
    const { byId, isValid } = deps.recallEngine.getLiveIndex(deps.memories)
    return renderRecentContext({
      boundedNotes: deps.boundNotes(deps.recent.notes),
      getActiveRecord: (id) => {
        const row = byId.get(id)
        return row !== undefined && isValid(id) ? row : undefined
      },
      sessionId,
      visible,
      view,
      ...pickDefined({ maxBytes, excludeDomains, excludeTexts }),
    })
  }

  renderCore(sessionId: SessionId, visible: ReadonlySet<number>, view: MemoryView, maxBytes?: number, _query?: string): string {
    const deps = this.getDeps()
    const { resolvedView, effective, slotAndDrift } = this.prepareViewState(deps, view, undefined, false)
    return this.renderCoreWith(deps, sessionId, visible, resolvedView, maxBytes, {
      approvedRecords: effective,
      isCodeDrifted: slotAndDrift.isCodeDrifted,
      activeSlotProfile: slotAndDrift.activeSlotProfile,
    }).text
  }

  renderRelevant(
    sessionId: SessionId,
    visible: ReadonlySet<number>,
    query: string,
    view: MemoryView,
    excludeIds: ReadonlySet<MemoryId>,
    maxBytes: number | undefined,
    limit: number,
    excludeTexts?: ReadonlySet<string>,
  ): string {
    const deps = this.getDeps()
    const nowMs = Date.now()
    const { resolvedView, snap, effective, slotAndDrift } = this.prepareViewState(deps, view, query, false, nowMs)
    return deps.recallEngine.renderRelevantContext(this.buildRelevantArgs(deps, {
      sessionId, visible, query, resolvedView, excludeIds, limit, effective, nowMs,
      hasTemporalBounds: snap.hasTemporalBounds, byId: snap.byId, visibleIdSet: snap.visibleIdSet,
      isCodeDrifted: slotAndDrift.isCodeDrifted, activeSlotProfile: slotAndDrift.activeSlotProfile,
      ...pickDefined({ maxBytes, excludeTexts }),
    }))
  }

  renderStable(sessionId: SessionId, visible: ReadonlySet<number>, view: MemoryView, maxBytes: number, _query?: string) {
    const deps = this.getDeps()
    return deps.recallEngine.renderStableContextCached(this.buildStableCacheArgs(deps, sessionId, visible, view, maxBytes))
  }

  renderStableSnapshot(sessionId: SessionId, visible: ReadonlySet<number>, view: MemoryView, maxBytes: number, _query?: string) {
    if (maxBytes <= 0) {
      return { text: '', recentText: '', coreText: '', coreIds: new Set<MemoryId>(), coreSnippets: new Map<MemoryId, string>() }
    }
    const deps = this.getDeps()
    return deps.recallEngine.renderStableContextSnapshotCached(this.buildStableCacheArgs(deps, sessionId, visible, view, maxBytes))
  }

  renderStableWithFrozenCore(
    sessionId: SessionId,
    visible: ReadonlySet<number>,
    view: MemoryView,
    frozenCoreText: string,
    maxBytes: number,
  ): string {
    if (maxBytes <= 0) return ''
    const deps = this.getDeps()
    const resolvedView = deps.resolveView(view)
    return deps.recallEngine.renderStableWithFrozenCoreCached({
      memories: deps.memories,
      recent: deps.recent,
      stableContextGeneration: deps.stableContextGeneration,
      prefsGeneration: deps.prefsGeneration,
      sessionId,
      visible,
      resolvedView,
      frozenCoreText,
      maxBytes,
      renderRecent: (budget, excludeTexts) => this.renderRecent(sessionId, visible, resolvedView, budget, undefined, excludeTexts),
      renderFallbackStable: budget => this.renderStable(sessionId, visible, resolvedView, budget).text,
    })
  }

  findActiveReplacement(oldId: MemoryId, view?: MemoryView) {
    const deps = this.getDeps()
    const resolvedView = view === undefined ? undefined : deps.resolveView(view)
    const { byId, isValid } = deps.recallEngine.getLiveIndex(deps.memories)
    return findActiveReplacementInRecords({
      records: deps.memories.records,
      byId,
      isValid,
      oldId,
      ...pickDefined({ resolvedView }),
    })
  }

  listActiveCoreCandidates(
    sessionId: SessionId,
    visible: ReadonlySet<number>,
    view: MemoryView,
    maxBytes: number,
    _query?: string,
  ): readonly {
    readonly id: MemoryId
    readonly category: MemoryCategory
    readonly scope: MemoryScope['kind']
    readonly text: string
    readonly truncated: boolean
  }[] {
    if (maxBytes <= 0) return []
    const deps = this.getDeps()
    return deps.recallEngine.listActiveCoreCandidatesCached(this.buildStableCacheArgs(deps, sessionId, visible, view, maxBytes))
  }

  renderRecalled(
    sessionId: SessionId,
    visible: ReadonlySet<number>,
    query: string,
    view: MemoryView,
    maxBytes: number | undefined,
    limit: number,
    stableMaxBytes: number,
  ): string {
    if (query.trim().length < 2) return ''
    const deps = this.getDeps()
    const nowMs = Date.now()
    const { resolvedView, snap, effective, slotAndDrift } = this.prepareViewState(deps, view, query, true, nowMs)
    const { coreIds } = deps.recallEngine.renderStableContextCached(
      this.buildStableCacheArgs(deps, sessionId, visible, resolvedView, stableMaxBytes),
    )
    return deps.recallEngine.renderRelevantContext(this.buildRelevantArgs(deps, {
      sessionId, visible, query, resolvedView, excludeIds: coreIds, limit, effective, nowMs,
      hasTemporalBounds: snap.hasTemporalBounds, byId: snap.byId, visibleIdSet: snap.visibleIdSet,
      isCodeDrifted: slotAndDrift.isCodeDrifted, activeSlotProfile: slotAndDrift.activeSlotProfile,
      ...pickDefined({ maxBytes }),
    }))
  }

  async renderRecalledAsyncDetailed(params: {
    readonly sessionId: SessionId
    readonly visible: ReadonlySet<number>
    readonly query: string
    readonly view: MemoryView
    readonly maxBytes?: number
    readonly limit: number
    readonly stableMaxBytes: number
    readonly signal?: AbortSignal
    readonly excludeTexts?: ReadonlySet<string>
    readonly overrideExcludeIds?: ReadonlySet<MemoryId>
    readonly skipSyncProbe?: boolean
    readonly recallStrategy?: MemoryRecallStrategy
    readonly latestUserText?: string
  }): Promise<RecalledContextResult> {
    const {
      sessionId, visible, query, view, maxBytes, limit, stableMaxBytes,
      signal, excludeTexts, overrideExcludeIds, skipSyncProbe, recallStrategy: explicitRecallStrategy, latestUserText,
    } = params
    const deps = this.getDeps()
    const recallStrategy = explicitRecallStrategy ?? deps.getRecallStrategy?.()
    const nowMs = Date.now()
    const { resolvedView, snap, effective, slotAndDrift } = this.prepareViewState(deps, view, query, true, nowMs)
    const coreIds = overrideExcludeIds ?? deps.recallEngine.renderStableContextCached(
      this.buildStableCacheArgs(deps, sessionId, visible, resolvedView, stableMaxBytes),
    ).coreIds
    const compartmentText = latestUserText !== undefined && latestUserText.trim().length > 0 ? latestUserText : query
    return deps.recallEngine.renderRecalledContextAsyncDetailed({
      sessionId,
      visible,
      query,
      view: resolvedView,
      maxBytesCap: deps.maxBytes,
      limit,
      coreIds,
      embeddingMode: deps.resolveEmbedding().mode,
      preferences: deps.preferences.items,
      usageTracker: deps.usageTracker,
      isCodeDrifted: slotAndDrift.isCodeDrifted,
      activeSlotProfile: slotAndDrift.activeSlotProfile,
      turnCompartment: classifyTurnCompartment(compartmentText, { hasWorkspace: resolvedView.workspaceId !== undefined }),
      onFallbackError: (error) => {
        deps.onDebugLog?.('avenlo-memory: async recall fallback to lexical: %s', error)
      },
      renderLexicalFallback: (cleaned, excluded) => deps.recallEngine.renderRelevantContextDetailed(this.buildRelevantArgs(deps, {
        sessionId, visible, query: cleaned, resolvedView, excludeIds: excluded, limit, effective, nowMs,
        hasTemporalBounds: snap.hasTemporalBounds, byId: snap.byId, visibleIdSet: snap.visibleIdSet,
        isCodeDrifted: slotAndDrift.isCodeDrifted, activeSlotProfile: slotAndDrift.activeSlotProfile,
        compartmentQuery: compartmentText,
        ...pickDefined({ maxBytes, excludeTexts }),
      })),
      recallReadOnly: (cleaned, candidateLimit, combinedSignal) =>
        deps.recallReadOnly(cleaned, resolvedView, candidateLimit, combinedSignal, skipSyncProbe, recallStrategy),
      ...pickDefined({ maxBytes, signal, excludeTexts, recallStrategy }),
    })
  }

  renderTurnContext(sessionId: SessionId, visible: ReadonlySet<number>, view: MemoryView, query: string, maxBytes: number): string {
    const deps = this.getDeps()
    return renderTurnContextWithBudget({
      query,
      maxBytes,
      renderStable: budget => this.renderStable(sessionId, visible, view, budget),
      renderRecent: (budget, excludeTexts) => this.renderRecent(sessionId, visible, view, budget, undefined, excludeTexts),
      renderCore: budget => this.renderCoreWith(deps, sessionId, visible, deps.resolveView(view), budget),
      renderRelevant: (excludeIds, budget, limit) => this.renderRelevant(sessionId, visible, query, view, excludeIds, budget, limit),
    })
  }
}
