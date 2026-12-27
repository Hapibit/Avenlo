/**
 * `avenlo-memory` 插件运行时公共辅助、跨进程摘要缓存、后台预热调度与 Cordis 服务/系统提示注册。
 * Strictly acyclic: never imports `index.ts`.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import {
  buildNextRootCoreProjection, collectInvalidatedDeliveredCoreIds, normalizePetDigestCacheKey,
  renderVoiceAndRecentForSession, type PendingRootDelta, type RootCoreProjection,
} from './index-prestep-helpers.ts'
import { pickDefined, touchLruMap } from './internal-helpers.ts'
import { enrichMemoryCardsWithModel, type ModelIndexRetryState } from './llm-index.ts'
import { resolveWorkspaceAnchors } from './memory-cards.ts'
import { recallOwnerGlobalMemories } from './owner-global-recall.ts'
import { consolidateCues } from './remote.ts'
import { createScopedMemoryRead } from './scoped-read.ts'
import { isSkydiveCueSession } from './sources.ts'
import type { MemoryStore } from './store.ts'
import { isLiveNonSubagentRoot, listLiveRootAgents } from './subagent-bridge.ts'
import type {
  MemoryId, MemoryPetDigestItem, MemoryPetDigestOptions, MemoryRecallStrategy, SessionMemoryLens,
} from './types.ts'
import { memoryView } from './workspace.ts'

/** 子代理投影与失效追踪状态。 */
export type SubagentProjection = {
  readonly rootSessionId: SessionId
  snapshotInjected: boolean
  readonly projectedIds: Set<MemoryId>
  readonly invalidatedIds: Set<MemoryId>
  readonly revokedByForget: Set<MemoryId>
  inheritedPrivacy: boolean
}

/** 单会话可见序号集合的弱引用缓存条目。 */
export type VisibleSeqsCacheEntry = {
  readonly nodesRef: readonly number[]
  readonly length: number
  readonly lastSeq: number | undefined
  readonly replaceGeneration: number
  readonly seqs: ReadonlySet<number>
}

/** 单轮采纳反馈收集缓存。 */
export type TurnAdoptionSignal = {
  turn: number
  userText: string
  readonly assistantParts: string[]
  readonly toolArgParts: string[]
}

/** 观察指定会话事件流的回调签名。 */
export type ObserveSessionFn = (sessionId: SessionId, signal: AbortSignal) => Promise<{
  readonly events: readonly SessionEvent[]
  readonly inheritedEventCount: number
  [Symbol.dispose](): void
}>

/**
 * 拼接消息内容中的非搭子前缀文本块。
 * @param content - 消息内容块数组。
 * @returns 非空且非 `[avenlo-companion:` 前缀的合并文本，否则返回 `undefined`。
 */
export function joinNonCompanionText(content: readonly { readonly type: string; readonly text?: string }[]): string | undefined {
  const joined = content
    .filter((b): b is { readonly type: 'text'; readonly text: string } => b.type === 'text' && typeof b.text === 'string')
    .map(b => b.text).join('\n').trim()
  return joined.length > 0 && !joined.startsWith('[avenlo-companion:') ? joined : undefined
}

/**
 * 安全读取非空消息 ID 字符串。
 * @param raw - 待检查的原始消息 ID。
 * @returns 非空字符串或 `undefined`。
 */
export function readMessageId(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined
}

interface LaunchEnvReader {
  get(name: string): { readonly value?: unknown } | undefined
}
interface CompanionSilentProvider {
  silent(): boolean
}
function isLaunchEnvReader(value: unknown): value is LaunchEnvReader {
  return typeof value === 'object' && value !== null && 'get' in value && typeof value.get === 'function'
}
function isCompanionSilentProvider(value: unknown): value is CompanionSilentProvider {
  return typeof value === 'object' && value !== null && 'silent' in value && typeof value.silent === 'function'
}

/**
 * 从 Cordis `launchEnvironment` 读取指定启动环境变量。
 * @param ctx - Cordis 上下文。
 * @param envName - 环境变量名称。
 * @returns 非空字符串值或 `undefined`。
 */
export function readLaunchEnv(ctx: Context, envName: string): string | undefined {
  const launchEnv: unknown = (ctx as { get(key: string): unknown }).get('launchEnvironment')
  if (!isLaunchEnvReader(launchEnv)) return undefined
  const entry = launchEnv.get(envName)
  if (entry === undefined) return undefined
  return typeof entry.value === 'string' && entry.value.trim().length > 0 ? entry.value : undefined
}

/**
 * 读取搭子服务当前的全局静默免打扰开关状态。
 * @param ctx - Cordis 上下文。
 * @returns 搭子服务存在且处于静默态时返回 `true`。
 */
export function isCompanionSilent(ctx: Context): boolean {
  const svc: unknown = (ctx as { get(key: string): unknown }).get('avenloCompanion')
  return isCompanionSilentProvider(svc) && svc.silent()
}

/**
 * 查找对应会话 ID 的存活非子代理根 Agent。
 * @param ctx - Cordis 上下文。
 * @param sessionId - 目标会话 ID。
 * @returns 存活的根 Agent 或 `undefined`。
 */
export function findLiveRoot(ctx: Context, sessionId: SessionId): Agent | undefined {
  const agents = ctx.get('agents')
  return listLiveRootAgents(agents).find(c => c.session.id === sessionId && isLiveNonSubagentRoot(agents, c))
}

/**
 * 解析工作区主目录路径（优先经 `workspaceRegistry.environments.mainDirectory`，回退旧 `path` 属性）。
 * @param ctx - Cordis 上下文。
 * @param registry - 可选工作区注册表。
 * @param ws - 工作区元数据对象。
 * @returns 非空工作区路径或 `undefined`。
 */
export function resolveWorkspaceMainDirectory(
  ctx: Context,
  registry: Context['workspaceRegistry'] | undefined,
  ws: {
    readonly id: WorkspaceId
    readonly defaultEnvironmentId?: Parameters<NonNullable<Context['workspaceRegistry']>['environments']['mainDirectory']>[0]
  },
): string | undefined {
  const environments: unknown = registry === undefined ? undefined : Reflect.get(registry, 'environments')
  if (
    environments !== undefined
    && typeof environments === 'object'
    && environments !== null
    && typeof Reflect.get(environments, 'mainDirectory') === 'function'
    && ws.defaultEnvironmentId !== undefined
  ) {
    try {
      const dir = registry?.environments.mainDirectory(ws.defaultEnvironmentId)
      if (typeof dir === 'string' && dir.trim().length > 0) return dir
    } catch (error) {
      ctx.logger.debug('avenlo-memory: workspace mainDirectory unavailable (%s): %s', ws.id, error)
    }
  }
  const legacyPath: unknown = Reflect.get(ws, 'path')
  return typeof legacyPath === 'string' && legacyPath.trim().length > 0 ? legacyPath : undefined
}

/**
 * 从根 Agent 待处理首轮收件箱提取查询文本，用于首次核心上下文渲染对齐。
 * @param agent - 根会话 Agent 实例。
 * @returns 拼接后的首轮查询文本。
 */
function extractFirstTurnPendingQuery(agent: Agent): string {
  const parts: string[] = []
  for (const message of agent.inbox.nextTurn) {
    for (const block of message.content) {
      if (block.type === 'text' && block.text.trim().length > 0) parts.push(block.text.trim())
    }
  }
  return parts.join('\n').trim()
}

/**
 * 创建按 `session.surface` 弱引用缓存的可见序号集合读取器。
 * @returns 根据 `Agent['session']` 返回当前可见序号只读集合的函数。
 */
export function createVisibleSeqsReader(): (session: Agent['session']) => ReadonlySet<number> {
  const visibleSeqsCache = new WeakMap<Agent['session'], VisibleSeqsCacheEntry>()
  return (session: Agent['session']): ReadonlySet<number> => {
    const { nodes, replaceGeneration } = session.surface
    const length = nodes.length
    const lastSeq = length > 0 ? nodes[length - 1] : undefined
    const cached = visibleSeqsCache.get(session)
    if (
      cached !== undefined && cached.nodesRef === nodes && cached.length === length
      && cached.lastSeq === lastSeq && cached.replaceGeneration === replaceGeneration
    ) return cached.seqs
    const seqs = new Set<number>(nodes)
    visibleSeqsCache.set(session, { nodesRef: nodes, length, lastSeq, replaceGeneration, seqs })
    return seqs
  }
}

/**
 * 同步所有已注册工作区的根目录路径与工作区锚点标识至 `MemoryStore`。
 * @param params - 上下文、存储、生命周期信号、已锚定路径表与在途任务追踪器。
 */
export function syncRegisteredWorkspaceAnchors(params: {
  readonly ctx: Context
  readonly store: MemoryStore
  readonly lifetimeSignal: AbortSignal
  readonly anchoredWorkspacePaths: Map<string, string>
  readonly trackInFlight: <T>(task: Promise<T>) => Promise<T>
}): void {
  const { ctx, store, lifetimeSignal, anchoredWorkspacePaths, trackInFlight } = params
  if (lifetimeSignal.aborted) return
  const registry = ctx.get('workspaceRegistry')
  const workspaces = typeof registry?.list === 'function' ? registry.list() : []
  for (const ws of workspaces) {
    const wsPath = resolveWorkspaceMainDirectory(ctx, registry, ws)
    if (wsPath === undefined) continue
    store.registerWorkspaceRoot(ws.id, wsPath)
    if (anchoredWorkspacePaths.get(ws.id) === wsPath) continue
    anchoredWorkspacePaths.set(ws.id, wsPath)
    void trackInFlight(resolveWorkspaceAnchors(wsPath)
      .then((identity) => { if (!lifetimeSignal.aborted) store.registerWorkspaceAnchor(ws.id, identity) })
      .catch((error: unknown) => {
        ctx.logger.debug('avenlo-memory: workspace anchor resolution deferred (%s): %s', ws.id, error)
      }))
  }
}

/**
 * 创建桌宠记忆摘要缓存与订阅管理器。
 * @param params - 上下文、存储访问器与生命周期中止信号。
 * @returns 摘要刷新、读取、订阅与清理句柄。
 */
export function createPetDigestManager(params: {
  readonly ctx: Context
  readonly getStore: () => MemoryStore
  readonly lifetimeSignal: AbortSignal
}): {
  readonly refreshDigest: () => void
  readonly getPetDigest: (now?: number, options?: MemoryPetDigestOptions) => readonly MemoryPetDigestItem[]
  readonly subscribe: (listener: (items: readonly MemoryPetDigestItem[]) => void) => () => void
  readonly clear: () => void
} {
  type CachedPetDigestEntry = {
    readonly items: readonly MemoryPetDigestItem[]
    readonly builtAt: number
    readonly nextStaleAt: number
    readonly storeRevision: string
  }
  const MAX_PET_DIGEST_CACHE_KEYS = 16
  const DEFAULT_PET_DIGEST_KEY = normalizePetDigestCacheKey()
  const digestSubscribers = new Set<(items: readonly MemoryPetDigestItem[]) => void>()
  const cachedDigests = new Map<string, CachedPetDigestEntry>()
  let lastNotifiedDigestRevision: string | undefined

  const refreshDigest = (): void => {
    if (params.lifetimeSignal.aborted) { cachedDigests.clear(); return }
    const store = params.getStore()
    const storeRevision = store.getPetDigestRevision()
    if (storeRevision === lastNotifiedDigestRevision) return
    lastNotifiedDigestRevision = storeRevision
    cachedDigests.clear()
    const now = Date.now()
    const defaultEntry: CachedPetDigestEntry = { builtAt: now, storeRevision, ...store.getPetDigestSnapshot(now) }
    touchLruMap(cachedDigests, DEFAULT_PET_DIGEST_KEY, defaultEntry, MAX_PET_DIGEST_CACHE_KEYS)
    for (const listener of [...digestSubscribers]) {
      try { listener(defaultEntry.items) } catch (listenerError) {
        params.ctx.logger.debug('avenlo-memory: digest subscriber isolated error: %s', listenerError)
      }
    }
  }

  return {
    refreshDigest,
    getPetDigest: (now = Date.now(), options?: MemoryPetDigestOptions) => {
      if (params.lifetimeSignal.aborted) return []
      const store = params.getStore()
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
      if (params.lifetimeSignal.aborted) return () => {}
      digestSubscribers.add(listener)
      return () => { digestSubscribers.delete(listener) }
    },
    clear: () => { cachedDigests.clear(); digestSubscribers.clear() },
  }
}

/**
 * 创建向量预热与 `model-first` 模型索引后台预热调度器。
 * @param params - 上下文、存储访问器、生命周期信号、召回策略读取器与在途任务追踪器。
 * @returns 调度、抢占与释放控制句柄。
 */
export function createWarmupScheduler(params: {
  readonly ctx: Context
  readonly getStore: () => MemoryStore
  readonly lifetimeSignal: AbortSignal
  readonly getRecallStrategy: () => MemoryRecallStrategy
  readonly trackInFlight: <T>(task: Promise<T>) => Promise<T>
}): {
  readonly scheduleVectorWarmup: () => void
  readonly scheduleModelIndexWarmup: () => void
  readonly scheduleInitialWarmupOnce: () => void
  readonly preemptModelIndexWarmup: () => void
  readonly dispose: () => void
} {
  let vectorWarmupTimer: ReturnType<typeof setTimeout> | undefined
  let modelIndexWarmupTimer: ReturnType<typeof setTimeout> | undefined
  let modelIndexWarmupCtrl: AbortController | undefined
  let modelIndexWarmupInFlight = false
  let initialWarmupScheduled = false
  const failedModelIndexAttempts = new Map<string, ModelIndexRetryState>()

  const scheduleVectorWarmup = (): void => {
    if (params.lifetimeSignal.aborted || params.getStore().getResolvedEmbedding().mode === 'lexical') return
    if (vectorWarmupTimer !== undefined) clearTimeout(vectorWarmupTimer)
    vectorWarmupTimer = setTimeout(() => {
      vectorWarmupTimer = undefined
      const store = params.getStore()
      if (params.lifetimeSignal.aborted || store.getResolvedEmbedding().mode === 'lexical') return
      void params.trackInFlight(store.warmVectorsAsync(params.lifetimeSignal, 32).catch((error: unknown) => {
        if (!params.lifetimeSignal.aborted) params.ctx.logger.debug('avenlo-memory: vector warmup deferred: %s', error)
      }))
    }, 1500)
    vectorWarmupTimer.unref()
  }

  const scheduleModelIndexWarmup = (): void => {
    if (params.lifetimeSignal.aborted || params.getRecallStrategy() !== 'model-first') return
    if (modelIndexWarmupTimer !== undefined) clearTimeout(modelIndexWarmupTimer)
    modelIndexWarmupTimer = setTimeout(() => {
      modelIndexWarmupTimer = undefined
      if (params.lifetimeSignal.aborted || modelIndexWarmupInFlight || params.getRecallStrategy() !== 'model-first') return
      const agents = params.ctx.get('agents')
      const idleRoot = listLiveRootAgents(agents).find(c =>
        isLiveNonSubagentRoot(agents, c) && c.status === 'idle' && c.inbox.nextTurn.length + c.inbox.nextStep.length === 0,
      )
      if (idleRoot === undefined) return
      let view: ReturnType<typeof memoryView>
      try { view = memoryView(params.ctx, idleRoot.session.id) } catch (error) {
        params.ctx.logger.debug('avenlo-memory: model index warmup view unavailable: %s', error)
        return
      }
      modelIndexWarmupInFlight = true
      const warmupCtrl = new AbortController()
      modelIndexWarmupCtrl = warmupCtrl
      const warmupSignal = AbortSignal.any([params.lifetimeSignal, warmupCtrl.signal])
      void params.trackInFlight(enrichMemoryCardsWithModel({
        ctx: params.ctx, agent: idleRoot, store: params.getStore(), view, signal: warmupSignal,
        maxBatch: 8, failedAttempts: failedModelIndexAttempts,
      }).catch((error: unknown) => {
        if (!warmupSignal.aborted) params.ctx.logger.debug('avenlo-memory: model index warmup deferred: %s', error)
      }).finally(() => {
        if (modelIndexWarmupCtrl === warmupCtrl) modelIndexWarmupCtrl = undefined
        modelIndexWarmupInFlight = false
      }))
    }, 3000)
    modelIndexWarmupTimer.unref()
  }

  return {
    scheduleVectorWarmup,
    scheduleModelIndexWarmup,
    scheduleInitialWarmupOnce: () => {
      if (initialWarmupScheduled || params.lifetimeSignal.aborted) return
      initialWarmupScheduled = true
      scheduleVectorWarmup()
      scheduleModelIndexWarmup()
    },
    preemptModelIndexWarmup: () => {
      if (modelIndexWarmupCtrl !== undefined) {
        modelIndexWarmupCtrl.abort(new Error('preempted by active turn'))
        modelIndexWarmupCtrl = undefined
      }
    },
    dispose: () => {
      if (vectorWarmupTimer !== undefined) { clearTimeout(vectorWarmupTimer); vectorWarmupTimer = undefined }
      if (modelIndexWarmupTimer !== undefined) { clearTimeout(modelIndexWarmupTimer); modelIndexWarmupTimer = undefined }
      modelIndexWarmupCtrl?.abort(new Error('avenlo-memory disposed'))
      modelIndexWarmupCtrl = undefined
      failedModelIndexAttempts.clear()
    },
  }
}

/**
 * 创建会话事件观察器（优先使用 `sessionQuery`，缺失时回退无界校验的内存事件镜像）。
 * @param params - 上下文、生命周期信号与内存事件镜像容器。
 * @returns 可释放的会话事件观察函数。
 */
export function createSessionObserver(params: {
  readonly ctx: Context
  readonly lifetimeSignal: AbortSignal
  readonly liveObservedEvents: Map<SessionId, SessionEvent[]>
  readonly overflowedObservedSessions: Set<SessionId>
}): ObserveSessionFn {
  return async (sessionId: SessionId, signal: AbortSignal) => {
    params.lifetimeSignal.throwIfAborted()
    signal.throwIfAborted()
    const query = params.ctx.get('sessionQuery')
    if (query !== undefined) {
      const observed = await query.observeSession(sessionId, { signal, projectionMode: 'none' })
      try {
        const events = await observed.data.readEvents()
        return {
          events,
          inheritedEventCount: observed.inheritedEventCount,
          [Symbol.dispose]() { observed[Symbol.dispose]() },
        }
      } catch (error) {
        observed[Symbol.dispose]()
        throw error
      }
    }
    const session = params.ctx.get('sessions')?.get(sessionId)
    if (session === undefined) throw new Error('memory: 当前会话不可观察。')
    if (params.overflowedObservedSessions.has(sessionId)) {
      throw new Error('memory: 当前会话的来源记录不完整（超出无 sessionQuery 镜像上限）。')
    }
    const events = params.liveObservedEvents.get(sessionId) ?? []
    const observedFrom = events[0]?.seq ?? session.seq
    if (observedFrom > session.inheritedEventCount || observedFrom + events.length !== session.seq) {
      throw new Error('memory: 当前会话的来源记录不完整。')
    }
    return { events: [...events], inheritedEventCount: session.inheritedEventCount, [Symbol.dispose]() {} }
  }
}

/**
 * 注册 `avenloMemoryRead`、`avenloMemoryContext`、`avenloMemoryDigest`、`avenloMemoryConsolidate` 四个 Cordis 服务
 * 以及 `avenlo-memory:recent` 系统提示上下文提供器。
 * @param params - 服务注册所需依赖集合。
 */
export function registerMemoryServicesAndPrompt(params: {
  readonly ctx: Context
  readonly store: MemoryStore
  readonly pluginName: string
  readonly lifetimeSignal: AbortSignal
  readonly maxRecentBytes: number
  readonly getVisibleSeqs: (session: Agent['session']) => ReadonlySet<number>
  readonly observe: ObserveSessionFn
  readonly getRecallStrategy: () => MemoryRecallStrategy
  readonly trackInFlight: <T>(task: Promise<T>) => Promise<T>
  readonly digestManager: ReturnType<typeof createPetDigestManager>
  readonly syncWorkspaceAnchors: () => void
  readonly rootCoreProjections: Map<SessionId, RootCoreProjection>
  readonly pendingRootDeltaCommits: Map<SessionId, PendingRootDelta>
}): void {
  const {
    ctx, store, pluginName, lifetimeSignal, maxRecentBytes, getVisibleSeqs, observe,
    getRecallStrategy, trackInFlight, digestManager, syncWorkspaceAnchors, rootCoreProjections, pendingRootDeltaCommits,
  } = params

  ctx.provide('avenloMemoryRead', createScopedMemoryRead(ctx, store, lifetimeSignal))
  ctx.provide('avenloMemoryContext', {
    renderForSession: (sessionId: string): string => {
      if (lifetimeSignal.aborted) return ''
      const agent = ctx.get('agents')?.list().find(candidate => candidate.session.id === sessionId)
      return agent === undefined ? '' : renderVoiceAndRecentForSession(ctx, store, sessionId, getVisibleSeqs(agent.session))
    },
    getSessionLens: (sessionId: string): SessionMemoryLens => {
      const trimmed = sessionId.trim()
      if (lifetimeSignal.aborted || trimmed.length === 0) return 'full'
      const sid = SessionId(trimmed)
      try {
        return store.applySessionPolicyToView(memoryView(ctx, sid)).lens ?? 'full'
      } catch (error) {
        ctx.logger.debug('avenlo-memory: getSessionLens fallback (%s): %s', trimmed, error)
        return store.getSessionPolicy(sid).lens
      }
    },
    hasLiveMemory: (memoryId: string): boolean => !lifetimeSignal.aborted && store.hasLiveMemory(memoryId),
    isTombstoned: (text, scope, options) => !lifetimeSignal.aborted && store.v3.isTombstoned(text, scope, options),
    classifyMemoryIds: (ids: readonly string[]) => {
      const liveIds = new Set<string>(), missingIds = new Set<string>()
      if (lifetimeSignal.aborted) return { liveIds, missingIds }
      for (const rawId of ids) {
        const trimmed = rawId.trim()
        if (trimmed.length === 0) continue
        if (store.hasLiveMemory(trimmed)) liveIds.add(trimmed)
        else missingIds.add(trimmed)
      }
      return { liveIds, missingIds }
    },
  })

  ctx.provide('avenloMemoryDigest', {
    getPetDigest: (now = Date.now(), options?: MemoryPetDigestOptions) => digestManager.getPetDigest(now, options),
    subscribe: listener => digestManager.subscribe(listener),
    recallOwnerGlobal: (query, limit, options) => (lifetimeSignal.aborted ? [] : recallOwnerGlobalMemories(store, query, limit, options)),
  })

  ctx.provide('avenloMemoryConsolidate', {
    hasUnconsolidatedCues: (sessionId?: string) => (lifetimeSignal.aborted ? false : store.getCueStatus(sessionId).count > 0),
    needsHygieneConsolidation: (sessionId?: string) => {
      if (lifetimeSignal.aborted) return false
      const view = sessionId !== undefined && sessionId.trim().length > 0 && !sessionId.startsWith('avenlo-pet:')
        ? memoryView(ctx, SessionId(sessionId)) : undefined
      return store.drafts().filter(d => d.draftReason === 'dream-hygiene').length < 3
        && store.inspectHealth(view).duplicates.length > 0
    },
    consolidateDream: async (sessionId: string, dayOrSignal?: string | AbortSignal, signal?: AbortSignal) => {
      const dreamDay = typeof dayOrSignal === 'string' ? dayOrSignal : undefined
      const callerSignal = typeof dayOrSignal === 'object' ? dayOrSignal : signal
      const combined = callerSignal === undefined ? lifetimeSignal : AbortSignal.any([lifetimeSignal, callerSignal])
      return trackInFlight(consolidateCues({
        ctx, store, sessionId, trigger: 'dream', ...pickDefined({ dreamDay }),
        signal: combined, observe, recallStrategy: getRecallStrategy(), trackBackgroundTask: trackInFlight,
      }))
    },
    recordEphemeralCue: async (payload) => {
      const isDisposed = (): boolean => lifetimeSignal.aborted
      if (isDisposed() || (typeof payload.sessionId === 'string' && isSkydiveCueSession(payload.sessionId))) return undefined
      const added = await trackInFlight(store.recordEphemeralCue(payload, lifetimeSignal))
      if (added !== undefined && !isDisposed()) digestManager.refreshDigest()
      return added
    },
    listPendingPetSessionIds: () => (lifetimeSignal.aborted ? [] : store.listPendingPetSessionIds()),
  })

  ctx.systemPrompt.context({
    name: 'avenlo-memory:recent', order: 230, required: true, interpolate: false,
    text: (context) => {
      if (lifetimeSignal.aborted) return ''
      const agent = context.agent
      if (agent === undefined || !isLiveNonSubagentRoot(ctx.get('agents'), agent)) return ''
      syncWorkspaceAnchors()
      const visibleSeqs = getVisibleSeqs(agent.session)
      const view = store.applySessionPolicyToView(memoryView(ctx, agent.session.id))
      const currentLens: SessionMemoryLens = view.lens ?? 'full'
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
        const firstTurnQuery = extractFirstTurnPendingQuery(agent)
        const snap = store.renderStableContextSnapshot(
          agent.session.id, visibleSeqs, view, maxRecentBytes,
          firstTurnQuery.length > 0 ? { query: firstTurnQuery } : undefined,
        )
        rootCoreProjections.set(agent.session.id, buildNextRootCoreProjection({
          existing, structuralReset, invalidatedCoreIds, replaceGeneration, workspaceKey,
          maxRecentBytes, currentLens, snap, session: agent.session, pluginName,
        }))
        return snap.text
      }
      return store.renderStableWithFrozenCore(agent.session.id, visibleSeqs, view, existing.frozenCoreText, maxRecentBytes)
    },
  })
}
