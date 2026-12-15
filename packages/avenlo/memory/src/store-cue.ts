/** Cue 缓冲适配、桌宠脱敏短摘构建与上下文投影/预召回预算编排辅助。 */

import type { SessionId } from '@deepseek-ai/dsh-session'
import { classifyTurnCompartment } from './confirmation-policy.ts'
import type { CueBuffer } from './cues.ts'
import type { MemoryDocument, RecentDocument } from './durable.ts'
import type { ResolvedMemoryEmbedding } from './embedding.ts'
import type { MemoryPreferencesDocument } from './preferences.ts'
import type { MemoryRuntimeDb } from './runtime-db.ts'
import type { ActiveSlotProfile } from './slot-firewall.ts'
import {
  buildPetDigestSnapshot,
  findActiveReplacementInRecords,
  renderCoreContextFromRecords,
  renderRecentContext,
  renderTurnContextWithBudget,
} from './store-context.ts'
import type { WorkspaceLivenessCoordinator } from './store-policy.ts'
import type { MemoryRecallEngine } from './store-recall.ts'
import type { MemoryUsageTracker } from './store-usage.ts'
import type {
  MemoryCategory,
  MemoryCue,
  MemoryCueStatus,
  MemoryDomain,
  MemoryId,
  MemoryPetDigestItem,
  MemoryPetDigestOptions,
  MemoryRecallOutcome,
  MemoryRecord,
  MemoryScope,
  MemoryView,
  RecentNote,
} from './types.ts'
import { isRecordValidAtTime } from './validity.ts'

/** 上下文投影与预算编排共享依赖切片。 */
export interface StoreContextDeps {
  /** 当前内存态长期记忆真源快照。 */
  readonly memories: MemoryDocument
  /** 当前内存态近期要点真源快照。 */
  readonly recent: RecentDocument
  /** 当前内存态偏好配置文档快照。 */
  readonly preferences: MemoryPreferencesDocument
  /** 实体检索内容代次。 */
  readonly contentGeneration: number
  /** 稳定态上下文缓存代次。 */
  readonly stableContextGeneration: number
  /** 偏好设置代次。 */
  readonly prefsGeneration: number
  /** 投影注入总字节上限。 */
  readonly maxBytes: number
  /** 裁剪近期要点列表的回调。 */
  readonly boundNotes: (notes: readonly RecentNote[]) => RecentNote[]
  /** BM25 与向量混合召回引擎。 */
  readonly recallEngine: MemoryRecallEngine
  /** 派生检索统计与效用追踪器。 */
  readonly usageTracker: MemoryUsageTracker
  /** 派生运行时 SQLite 内核。 */
  readonly runtimeDb: MemoryRuntimeDb
  /** 工作区代码锚点与语言槽协调器。 */
  readonly liveness: WorkspaceLivenessCoordinator
  /** 当前视图解析回调。 */
  readonly resolveView: (view: MemoryView) => MemoryView
  /** 实时嵌入路由解析回调。 */
  readonly resolveEmbedding: () => ResolvedMemoryEmbedding
  /** 异步只读混合召回回调。 */
  readonly recallReadOnly: (
    query: string,
    resolvedView: MemoryView,
    limit: number,
    signal: AbortSignal,
    skipSyncProbe?: boolean,
  ) => Promise<MemoryRecallOutcome>
}

/** 封装可选 `CueBuffer` 的环形线索写入、状态查询与桌宠摘要生成适配器。 */
export class StoreCueAdapter {
  constructor(private readonly cueBuffer?: CueBuffer) {}

  /**
   * 0-Token 记录根会话真实用户消息或已核实 ASR 的情境线索。
   * @param sessionId - 根会话标识。
   * @param seq - 会话事件序号。
   * @param text - 真实用户文本。
   * @param signal - 可选取消信号。
   * @returns 入环线索副本或 `undefined`。
   */
  recordUserCue(sessionId: SessionId, seq: number, text: string, signal?: AbortSignal): Promise<MemoryCue | undefined> {
    return this.cueBuffer === undefined ? Promise.resolve(undefined) : this.cueBuffer.recordUserMessage(sessionId, seq, text, signal)
  }

  /**
   * 0-Token 记录桌宠自由聊等轻量对话中的用户情境线索。
   * @param payload - 桌宠标识、用户输入文本及可选会话上下文。
   * @param signal - 可选取消信号。
   * @returns 入环线索副本或 `undefined`。
   */
  recordEphemeralCue(payload: Parameters<CueBuffer['recordEphemeralCue']>[0], signal?: AbortSignal): Promise<MemoryCue | undefined> {
    return this.cueBuffer === undefined ? Promise.resolve(undefined) : this.cueBuffer.recordEphemeralCue(payload, signal)
  }

  /**
   * 0-Token 记录根会话共创工具调用的情境线索。
   * @param sessionId - 根会话标识。
   * @param seq - 事件序号。
   * @param toolName - 工具名称。
   * @param rawArgs - 原始参数。
   * @param signal - 可选取消信号。
   * @returns 入环线索副本或 `undefined`。
   */
  recordToolCue(
    sessionId: SessionId,
    seq: number,
    toolName: string,
    rawArgs: unknown,
    signal?: AbortSignal,
  ): Promise<MemoryCue | undefined> {
    if (this.cueBuffer === undefined) return Promise.resolve(undefined)
    return this.cueBuffer.recordToolCollaboration(sessionId, seq, toolName, rawArgs, signal)
  }

  /**
   * 记录压缩折叠事件序号对未巩固线索的覆盖状态。
   * @param sessionId - 根会话标识。
   * @param shadowedSeqs - 被压缩折叠的序号列表。
   * @param signal - 可选取消信号。
   */
  noteCompactionSummary(sessionId: SessionId, shadowedSeqs: readonly number[], signal?: AbortSignal): Promise<void> {
    return this.cueBuffer === undefined ? Promise.resolve() : this.cueBuffer.noteCompactionSummary(sessionId, shadowedSeqs, signal)
  }

  /**
   * 读取当前尚未巩固的线索副本。
   * @param sessionId - 可选目标会话过滤。
   * @returns 未巩固线索列表。
   */
  listUnconsolidated(sessionId?: SessionId): MemoryCue[] {
    return this.cueBuffer?.listUnconsolidated(sessionId) ?? []
  }

  /**
   * 检查指定会话与消息序号是否已被用户撤回或遗忘抑制。
   * @param sessionId - 目标会话标识。
   * @param seq - 消息事件序号。
   * @returns 已抑制时返回 `true`。
   */
  isSeqSuppressed(sessionId: string, seq: number): boolean {
    return this.cueBuffer?.isSeqSuppressed(sessionId, seq) ?? false
  }

  /**
   * 列出当前存在未巩固线索的桌宠虚拟会话标识。
   * @returns 待巩固桌宠虚拟会话标识列表。
   */
  listPendingPetSessionIds(): string[] {
    return this.cueBuffer?.listPendingPetSessionIds() ?? []
  }

  /**
   * 读取顶栏胶囊所需的未巩固线索统计与轻提示标记。
   * @param sessionId - 可选目标会话标识。
   * @returns 线索计数、提示标记与最近做梦日。
   */
  getStatus(sessionId?: string): MemoryCueStatus {
    return this.cueBuffer?.getStatus(sessionId) ?? { count: 0, shouldPrompt: false }
  }

  /**
   * 忽略当前会话（或全局）已累积线索的整理提示。
   * @param sessionId - 可选目标会话标识。
   * @param signal - 可选取消信号。
   */
  dismissPrompt(sessionId?: string, signal?: AbortSignal): Promise<void> {
    return this.cueBuffer === undefined ? Promise.resolve() : this.cueBuffer.dismissPrompt(sessionId, signal)
  }

  /**
   * 将指定线索标记为已完成巩固，并可选记录当日睡前做梦巩固标记。
   * @param cueIds - 已处理线索身份列表。
   * @param options - 可选会话清理与做梦日期。
   * @param signal - 可选取消信号。
   */
  markConsolidated(
    cueIds: readonly string[],
    options?: { sessionId?: string; dreamDay?: string },
    signal?: AbortSignal,
  ): Promise<void> {
    return this.cueBuffer === undefined ? Promise.resolve() : this.cueBuffer.markConsolidated(cueIds, options, signal)
  }

  /**
   * 提取脱敏桌宠短摘与最早过期/出窗时间戳快照。
   * @param params - 包含已核准全局记忆、文档、偏好列表、基准时间及可选窗限的参数对象。
   * @returns 脱敏短摘数组及最早过期时间。
   */
  getPetDigestSnapshot(params: {
    readonly approvedRecords: readonly MemoryRecord[]
    readonly memories: MemoryDocument
    readonly preferences: MemoryPreferencesDocument['items']
    readonly now: number
    readonly options?: MemoryPetDigestOptions
  }): { readonly items: readonly MemoryPetDigestItem[]; readonly nextStaleAt: number } {
    return buildPetDigestSnapshot({
      approvedRecords: params.approvedRecords,
      memories: params.memories,
      preferences: params.preferences,
      ...(this.cueBuffer === undefined ? {} : { unconsolidatedCues: this.cueBuffer.listUnconsolidated() }),
      now: params.now,
      ...(params.options === undefined ? {} : { options: params.options }),
    })
  }

  /**
   * 等待线索缓冲队列空闲。
   * @returns 在内部串行队列排空后兑现。
   */
  idle(): Promise<void> {
    return this.cueBuffer?.idle() ?? Promise.resolve()
  }

  /**
   * 关闭线索缓冲实例释放文件锁和内存状态。
   */
  close(): void {
    this.cueBuffer?.close()
  }
}

/**
 * 列出当前解析视图下所有处于活跃状态且满足作用域/滤镜约束的长期记忆条目，并检测是否存在双时态上下界。
 * @param memories - 长期记忆文档。
 * @param recallEngine - 用于获取活跃有效性索引的召回引擎。
 * @param resolvedView - 已解析的权威视图。
 * @returns 有效记忆数组及是否含有时态约束标志。
 */
function listEffectiveRecordsInView(
  memories: MemoryDocument,
  recallEngine: MemoryRecallEngine,
  resolvedView: MemoryView,
): {
  readonly records: MemoryRecord[]
  readonly hasTemporalBounds: boolean
  readonly byId: ReadonlyMap<MemoryId, MemoryRecord>
  readonly visibleIdSet: ReadonlySet<string>
} {
  return recallEngine.getEffectiveViewSnapshot(memories, resolvedView)
}

/**
 * 渲染有界的近期要点 XML 上下文块。
 * @param deps - 存储只读依赖切片。
 * @param params - 会话、可见消息集合、视图、字节上限与域排除参数。
 * @returns 字面 XML 包装的近期要点或空字符串。
 */
export function renderStoreRecent(
  deps: StoreContextDeps,
  params: {
    readonly sessionId: SessionId
    readonly visible: ReadonlySet<number>
    readonly view: MemoryView
    readonly maxBytes?: number
    readonly excludeDomains?: readonly MemoryDomain[]
  },
): string {
  const { byId, isValid } = deps.recallEngine.getLiveIndex(deps.memories)
  return renderRecentContext({
    boundedNotes: deps.boundNotes(deps.recent.notes),
    getActiveRecord: (id) => {
      const row = byId.get(id)
      return row !== undefined && isValid(id) ? row : undefined
    },
    sessionId: params.sessionId,
    visible: params.visible,
    view: params.view,
    ...(params.maxBytes === undefined ? {} : { maxBytes: params.maxBytes }),
    ...(params.excludeDomains === undefined ? {} : { excludeDomains: params.excludeDomains }),
  })
}

function renderCoreWithDeps(
  deps: StoreContextDeps,
  sessionId: SessionId,
  visible: ReadonlySet<number>,
  view: MemoryView,
  maxBytes?: number,
  precomputed?: {
    readonly approvedRecords?: readonly MemoryRecord[]
    readonly isCodeDrifted?: (record: MemoryRecord) => boolean
    readonly activeSlotProfile?: ActiveSlotProfile
  },
): { readonly text: string; readonly ids: ReadonlySet<MemoryId> } {
  return renderCoreContextFromRecords({
    approvedRecords: precomputed?.approvedRecords ?? listEffectiveRecordsInView(deps.memories, deps.recallEngine, view).records,
    preferences: deps.preferences.items,
    maxBytesCap: deps.maxBytes,
    sessionId,
    visible,
    utilityScoreOf: id => deps.usageTracker.utilityScoreOf(id),
    ...(precomputed?.isCodeDrifted === undefined ? {} : { isCodeDrifted: precomputed.isCodeDrifted }),
    ...(precomputed?.activeSlotProfile === undefined ? {} : { activeSlotProfile: precomputed.activeSlotProfile }),
    ...(maxBytes === undefined ? {} : { maxBytes }),
  })
}

/**
 * 渲染 `<core_memory>` 核心长期记忆上下文块。
 * @param deps - 存储只读依赖切片。
 * @param params - 会话、可见消息集合、视图、字节上限及可选查询文本。
 * @returns 有界 `<core_memory>` 块或空字符串。
 */
export function renderStoreCoreContext(
  deps: StoreContextDeps,
  params: {
    readonly sessionId: SessionId
    readonly visible: ReadonlySet<number>
    readonly view: MemoryView
    readonly maxBytes?: number
    readonly query?: string
  },
): string {
  const resolvedView = deps.resolveView(params.view)
  const { records: approvedRecords } = listEffectiveRecordsInView(deps.memories, deps.recallEngine, resolvedView)
  const { isCodeDrifted, activeSlotProfile } = deps.liveness.computeViewSlotAndDriftState({
    resolvedView,
    approved: approvedRecords,
    includeKeys: false,
    ...(params.query === undefined ? {} : { query: params.query }),
  })
  return renderCoreWithDeps(deps, params.sessionId, params.visible, resolvedView, params.maxBytes, {
    approvedRecords,
    isCodeDrifted,
    activeSlotProfile,
  }).text
}

/**
 * 渲染同步本地 `<recalled_memory>` 预召回上下文块。
 * @param deps - 存储只读依赖切片。
 * @param params - 会话、查询、排除集与预算参数。
 * @returns 有界 `<recalled_memory>` 块或空字符串。
 */
export function renderStoreRelevantContext(
  deps: StoreContextDeps,
  params: {
    readonly sessionId: SessionId
    readonly visible: ReadonlySet<number>
    readonly query: string
    readonly view: MemoryView
    readonly excludeIds: ReadonlySet<MemoryId>
    readonly maxBytes?: number
    readonly limit: number
    readonly excludeTexts?: ReadonlySet<string>
  },
): string {
  const resolvedView = deps.resolveView(params.view)
  const nowMs = Date.now()
  const { records, hasTemporalBounds, byId, visibleIdSet } = listEffectiveRecordsInView(deps.memories, deps.recallEngine, resolvedView)
  const effective = hasTemporalBounds ? records.filter(item => isRecordValidAtTime(item, nowMs)) : records
  const { isCodeDrifted, activeSlotProfile } = deps.liveness.computeViewSlotAndDriftState({
    resolvedView,
    approved: effective,
    query: params.query,
    includeKeys: false,
  })
  return renderRelevantWithPrecomputed(deps, {
    sessionId: params.sessionId,
    visible: params.visible,
    query: params.query,
    resolvedView,
    excludeIds: params.excludeIds,
    ...(params.maxBytes === undefined ? {} : { maxBytes: params.maxBytes }),
    limit: params.limit,
    ...(params.excludeTexts === undefined ? {} : { excludeTexts: params.excludeTexts }),
    effective,
    ...(hasTemporalBounds ? {} : { effectiveById: byId, visibleIdSet }),
    nowMs,
    isCodeDrifted,
    activeSlotProfile,
  })
}

function renderRelevantWithPrecomputed(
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
    readonly effectiveById?: ReadonlyMap<MemoryId, MemoryRecord>
    readonly visibleIdSet?: ReadonlySet<string>
    readonly nowMs: number
    readonly isCodeDrifted: (record: MemoryRecord) => boolean
    readonly activeSlotProfile: ActiveSlotProfile
  },
): string {
  const turnCompartment = classifyTurnCompartment(params.query, { hasWorkspace: params.resolvedView.workspaceId !== undefined })
  return deps.recallEngine.renderRelevantContext({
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
    ...(params.maxBytes === undefined ? {} : { maxBytes: params.maxBytes }),
    limit: params.limit,
    ...(params.excludeTexts === undefined ? {} : { excludeTexts: params.excludeTexts }),
    usageTracker: deps.usageTracker,
    runtimeDb: deps.runtimeDb,
    isCodeDrifted: params.isCodeDrifted,
    activeSlotProfile: params.activeSlotProfile,
    turnCompartment,
    effective: params.effective,
    ...(params.effectiveById === undefined ? {} : { effectiveById: params.effectiveById }),
    ...(params.visibleIdSet === undefined ? {} : { visibleIdSet: params.visibleIdSet }),
    nowMs: params.nowMs,
  })
}

/**
 * 渲染带缓存在内的稳定态上下文（`<recent_memory>` + `<core_memory>`）。
 * @param deps - 存储只读依赖切片。
 * @param params - 会话、视图、预算、查询选项及可选预计算状态。
 * @returns 稳定态上下文文本与命中 `<core_memory>` 的 ID 集合。
 */
export function renderStoreStableContext(
  deps: StoreContextDeps,
  params: {
    readonly sessionId: SessionId
    readonly visible: ReadonlySet<number>
    readonly view: MemoryView
    readonly maxBytes: number
    readonly query?: string
    readonly precomputed?: {
      readonly approvedRecords: readonly MemoryRecord[]
      readonly isCodeDrifted: (record: MemoryRecord) => boolean
      readonly activeSlotProfile: ActiveSlotProfile
      readonly slotProfileKey: string
      readonly codeDriftKey: string
    }
  },
): { readonly text: string; readonly coreIds: ReadonlySet<MemoryId> } {
  const { sessionId, visible, view, maxBytes, query, precomputed } = params
  const resolvedView = deps.resolveView(view)
  const approvedRecords = precomputed?.approvedRecords
    ?? listEffectiveRecordsInView(deps.memories, deps.recallEngine, resolvedView).records
  const { isCodeDrifted, activeSlotProfile, slotProfileKey, codeDriftKey } = precomputed
    ?? deps.liveness.computeViewSlotAndDriftState({
      resolvedView,
      approved: approvedRecords,
      ...(query === undefined ? {} : { query }),
    })
  return deps.recallEngine.renderStableContextCached({
    memories: deps.memories,
    recent: deps.recent,
    stableContextGeneration: deps.stableContextGeneration,
    prefsGeneration: deps.prefsGeneration,
    sessionId,
    visible,
    resolvedView,
    maxBytes,
    slotProfileKey,
    codeDriftKey,
    renderCore: budget => renderCoreWithDeps(deps, sessionId, visible, resolvedView, budget, {
      approvedRecords,
      isCodeDrifted,
      activeSlotProfile,
    }),
    renderRecent: budget => renderStoreRecent(deps, { sessionId, visible, view: resolvedView, maxBytes: budget }),
  })
}

/**
 * 渲染带结构拆分信息的稳定态上下文快照。
 * @param deps - 存储只读依赖切片。
 * @param params - 会话、视图、预算与查询选项。
 * @returns 拆分的 `<recent_memory>` / `<core_memory>` 快照。
 */
export function renderStoreStableSnapshot(
  deps: StoreContextDeps,
  params: {
    readonly sessionId: SessionId
    readonly visible: ReadonlySet<number>
    readonly view: MemoryView
    readonly maxBytes: number
    readonly query?: string
  },
): {
  readonly text: string
  readonly recentText: string
  readonly coreText: string
  readonly coreIds: ReadonlySet<MemoryId>
  readonly coreSnippets: ReadonlyMap<MemoryId, string>
} {
  const { sessionId, visible, view, maxBytes, query } = params
  if (maxBytes <= 0) return { text: '', recentText: '', coreText: '', coreIds: new Set(), coreSnippets: new Map() }
  const resolvedView = deps.resolveView(view)
  const { records: approvedRecords } = listEffectiveRecordsInView(deps.memories, deps.recallEngine, resolvedView)
  const { isCodeDrifted, activeSlotProfile, slotProfileKey, codeDriftKey } = deps.liveness.computeViewSlotAndDriftState({
    resolvedView,
    approved: approvedRecords,
    ...(query === undefined ? {} : { query }),
  })
  return deps.recallEngine.renderStableContextSnapshotCached({
    memories: deps.memories,
    recent: deps.recent,
    stableContextGeneration: deps.stableContextGeneration,
    prefsGeneration: deps.prefsGeneration,
    sessionId,
    visible,
    resolvedView,
    maxBytes,
    slotProfileKey,
    codeDriftKey,
    renderCore: budget => renderCoreWithDeps(deps, sessionId, visible, resolvedView, budget, {
      approvedRecords,
      isCodeDrifted,
      activeSlotProfile,
    }),
    renderRecent: budget => renderStoreRecent(deps, { sessionId, visible, view: resolvedView, maxBytes: budget }),
  })
}

/**
 * 根会话冻结期渲染：保持首轮 `<core_memory>` 字节不变，将剩余预算分配给 `<recent_memory>`。
 * @param deps - 存储只读依赖切片。
 * @param params - 会话、可见集合、视图、冻结核心文本与总预算。
 * @returns 稳定冻结后的完整上下文块。
 */
export function renderStoreStableWithFrozenCore(
  deps: StoreContextDeps,
  params: {
    readonly sessionId: SessionId
    readonly visible: ReadonlySet<number>
    readonly view: MemoryView
    readonly frozenCoreText: string
    readonly maxBytes: number
  },
): string {
  if (params.maxBytes <= 0) return ''
  const resolvedView = deps.resolveView(params.view)
  return deps.recallEngine.renderStableWithFrozenCoreCached({
    memories: deps.memories,
    recent: deps.recent,
    stableContextGeneration: deps.stableContextGeneration,
    prefsGeneration: deps.prefsGeneration,
    sessionId: params.sessionId,
    visible: params.visible,
    resolvedView,
    frozenCoreText: params.frozenCoreText,
    maxBytes: params.maxBytes,
    renderRecent: budget =>
      renderStoreRecent(deps, { sessionId: params.sessionId, visible: params.visible, view: resolvedView, maxBytes: budget }),
    renderFallbackStable: budget => renderStoreStableContext(deps, {
      sessionId: params.sessionId,
      visible: params.visible,
      view: resolvedView,
      maxBytes: budget,
    }).text,
  })
}

/**
 * 查找演化链路中替换旧条目的当前有效最新记录。
 * @param deps - 存储只读依赖切片。
 * @param oldId - 已被替代或撤销的旧条目 ID。
 * @param view - 可选当前可见视图。
 * @returns 最新有效替换条目的 ID 与摘要信息，不存在时返回 `undefined`。
 */
export function findStoreActiveReplacement(
  deps: StoreContextDeps,
  oldId: MemoryId,
  view?: MemoryView,
): { readonly id: MemoryId; readonly snippet: string; readonly truncated: boolean } | undefined {
  const resolvedView = view === undefined ? undefined : deps.resolveView(view)
  const { byId, isValid } = deps.recallEngine.getLiveIndex(deps.memories)
  return findActiveReplacementInRecords({
    records: deps.memories.records,
    byId,
    isValid,
    oldId,
    ...(resolvedView === undefined ? {} : { resolvedView }),
  })
}

/**
 * 列出当前应纳入 `<core_memory>` 的有效核心条目摘要列表。
 * @param deps - 存储只读依赖切片。
 * @param params - 会话、视图、预算及可选查询文本。
 * @returns 活跃核心条目候选列表。
 */
export function listStoreActiveCoreCandidates(
  deps: StoreContextDeps,
  params: {
    readonly sessionId: SessionId
    readonly visible: ReadonlySet<number>
    readonly view: MemoryView
    readonly maxBytes: number
    readonly query?: string
  },
): readonly {
  readonly id: MemoryId
  readonly category: MemoryCategory
  readonly scope: MemoryScope['kind']
  readonly text: string
  readonly truncated: boolean
}[] {
  const { sessionId, visible, view, maxBytes, query } = params
  if (maxBytes <= 0) return []
  const resolvedView = deps.resolveView(view)
  const { records: approvedRecords } = listEffectiveRecordsInView(deps.memories, deps.recallEngine, resolvedView)
  const { isCodeDrifted, activeSlotProfile, slotProfileKey, codeDriftKey } = deps.liveness.computeViewSlotAndDriftState({
    resolvedView,
    approved: approvedRecords,
    ...(query === undefined ? {} : { query }),
  })
  return deps.recallEngine.listActiveCoreCandidatesCached({
    memories: deps.memories,
    recent: deps.recent,
    stableContextGeneration: deps.stableContextGeneration,
    prefsGeneration: deps.prefsGeneration,
    sessionId,
    visible,
    resolvedView,
    maxBytes,
    slotProfileKey,
    codeDriftKey,
    renderCore: budget => renderCoreWithDeps(deps, sessionId, visible, resolvedView, budget, {
      approvedRecords,
      isCodeDrifted,
      activeSlotProfile,
    }),
    renderRecent: budget => renderStoreRecent(deps, { sessionId, visible, view: resolvedView, maxBytes: budget }),
  })
}

/**
 * 渲染单轮易变预召回 `<recalled_memory>` 上下文，自动排除已注入 `<core_memory>` 的条目。
 * @param deps - 存储只读依赖切片。
 * @param params - 会话、可见集合、查询文本、视图、预召回上限与稳定态预算。
 * @returns 有界 `<recalled_memory>` 块或空字符串。
 */
export function renderStoreRecalledContext(
  deps: StoreContextDeps,
  params: {
    readonly sessionId: SessionId
    readonly visible: ReadonlySet<number>
    readonly query: string
    readonly view: MemoryView
    readonly maxBytes?: number
    readonly limit: number
    readonly stableMaxBytes: number
  },
): string {
  if (params.query.trim().length < 2) return ''
  const resolvedView = deps.resolveView(params.view)
  const nowMs = Date.now()
  const { records: approvedRecords, hasTemporalBounds, byId, visibleIdSet } = listEffectiveRecordsInView(
    deps.memories,
    deps.recallEngine,
    resolvedView,
  )
  const effective = hasTemporalBounds ? approvedRecords.filter(item => isRecordValidAtTime(item, nowMs)) : approvedRecords
  const slotAndDrift = deps.liveness.computeViewSlotAndDriftState({
    resolvedView,
    approved: effective,
    query: params.query,
  })
  const { coreIds } = renderStoreStableContext(deps, {
    sessionId: params.sessionId,
    visible: params.visible,
    view: resolvedView,
    maxBytes: params.stableMaxBytes,
    query: params.query,
    precomputed: { approvedRecords, ...slotAndDrift },
  })
  return renderRelevantWithPrecomputed(deps, {
    sessionId: params.sessionId,
    visible: params.visible,
    query: params.query,
    resolvedView,
    excludeIds: coreIds,
    ...(params.maxBytes === undefined ? {} : { maxBytes: params.maxBytes }),
    limit: params.limit,
    effective,
    ...(hasTemporalBounds ? {} : { effectiveById: byId, visibleIdSet }),
    nowMs,
    isCodeDrifted: slotAndDrift.isCodeDrifted,
    activeSlotProfile: slotAndDrift.activeSlotProfile,
  })
}

/**
 * 异步渲染单轮 `<recalled_memory>` 并返回实际命中的记忆 ID 列表，必要时平滑降级为纯本地 BM25。
 * @param deps - 存储只读依赖切片。
 * @param params - 召回查询、预算、排除集与取消信号。
 * @returns 有界的 `<recalled_memory>` 文本块与实际命中的记忆 ID 列表。
 */
export async function renderStoreRecalledContextAsyncDetailed(
  deps: StoreContextDeps,
  params: {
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
  },
): Promise<{ readonly text: string; readonly ids: readonly MemoryId[] }> {
  const {
    sessionId, visible, query, view, maxBytes, limit, stableMaxBytes,
    signal, excludeTexts, overrideExcludeIds, skipSyncProbe,
  } = params
  const resolvedView = deps.resolveView(view)
  const nowMs = Date.now()
  const { records: approvedRecords, hasTemporalBounds, byId, visibleIdSet } = listEffectiveRecordsInView(
    deps.memories,
    deps.recallEngine,
    resolvedView,
  )
  const effective = hasTemporalBounds ? approvedRecords.filter(item => isRecordValidAtTime(item, nowMs)) : approvedRecords
  const slotAndDrift = deps.liveness.computeViewSlotAndDriftState({
    resolvedView,
    approved: effective,
    query,
  })
  const { isCodeDrifted, activeSlotProfile } = slotAndDrift
  const turnCompartment = classifyTurnCompartment(query, { hasWorkspace: resolvedView.workspaceId !== undefined })
  const coreIds = overrideExcludeIds ?? renderStoreStableContext(deps, {
    sessionId,
    visible,
    view: resolvedView,
    maxBytes: stableMaxBytes,
    query,
    precomputed: { approvedRecords, ...slotAndDrift },
  }).coreIds
  return deps.recallEngine.renderRecalledContextAsyncDetailed({
    sessionId,
    visible,
    query,
    view: resolvedView,
    ...(maxBytes === undefined ? {} : { maxBytes }),
    maxBytesCap: deps.maxBytes,
    limit,
    ...(signal === undefined ? {} : { signal }),
    ...(excludeTexts === undefined ? {} : { excludeTexts }),
    coreIds,
    embeddingMode: deps.resolveEmbedding().mode,
    preferences: deps.preferences.items,
    usageTracker: deps.usageTracker,
    isCodeDrifted,
    activeSlotProfile,
    turnCompartment,
    renderLexicalFallback: (cleaned, excluded) =>
      deps.recallEngine.renderRelevantContextDetailed({
        memories: deps.memories,
        preferencesDoc: deps.preferences,
        contentGeneration: deps.contentGeneration,
        prefsGeneration: deps.prefsGeneration,
        maxBytesCap: deps.maxBytes,
        sessionId,
        visible,
        query: cleaned,
        resolvedView,
        excludeIds: excluded,
        ...(maxBytes === undefined ? {} : { maxBytes }),
        limit,
        ...(excludeTexts === undefined ? {} : { excludeTexts }),
        usageTracker: deps.usageTracker,
        runtimeDb: deps.runtimeDb,
        isCodeDrifted,
        activeSlotProfile,
        turnCompartment,
        effective,
        ...(hasTemporalBounds ? {} : { effectiveById: byId, visibleIdSet }),
        nowMs,
      }),
    recallReadOnly: (cleaned, candidateLimit, combinedSignal) =>
      deps.recallReadOnly(cleaned, resolvedView, candidateLimit, combinedSignal, skipSyncProbe),
  })
}

/**
 * 按总字节预算依次注入 `<recent_memory>`、`<core_memory>` 与 `<recalled_memory>`。
 * @param deps - 存储只读依赖切片。
 * @param params - 会话、可见集合、视图、查询文本及总字节预算。
 * @returns 合并后的上下文块或空字符串。
 */
export function renderStoreTurnContext(
  deps: StoreContextDeps,
  params: {
    readonly sessionId: SessionId
    readonly visible: ReadonlySet<number>
    readonly view: MemoryView
    readonly query: string
    readonly maxBytes: number
  },
): string {
  const { sessionId, visible, view, query, maxBytes } = params
  return renderTurnContextWithBudget({
    query,
    maxBytes,
    renderStable: budget => renderStoreStableContext(deps, { sessionId, visible, view, maxBytes: budget }),
    renderRecent: budget => renderStoreRecent(deps, { sessionId, visible, view, maxBytes: budget }),
    renderCore: budget => renderCoreWithDeps(deps, sessionId, visible, deps.resolveView(view), budget),
    renderRelevant: (excludeIds, budget, limit) => renderStoreRelevantContext(deps, {
      sessionId,
      visible,
      query,
      view,
      excludeIds,
      maxBytes: budget,
      limit,
    }),
  })
}
