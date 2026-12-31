/** Host 拥有全局搭子投影，根会话只另登记自己的表达姿态；单一权威数据库为 `avenlo-core.sqlite`。 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-plugin-state'
import type {} from '@deepseek-ai/dsh-tools'
import { isAvenloCompanionCapablePreset } from '@deepseek-ai/dsh-avenlo-contracts'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import PluginState, { type DomainHandle } from '@deepseek-ai/dsh-plugin-state'
import { CompanionStore } from './store.ts'
import type { CompanionExtendedPetAction, CompanionVibePreset } from './store.ts'
import { PET_INTERACTION_SPECS } from './body-action-transition.ts'
import { emitCompanionUpdated, emitRelationshipChanged } from './events.ts'
import {
  isPureEngineeringTurnText,
  renderTutoringAffectDynamicContext,
  renderTutoringAffectGuide,
} from './context.ts'
import { createExpressionContextRenderer } from './index-expression-hook.ts'
import {
  createSharedMemoryCountReader,
  extractArbiterFocusFromPulse,
  hasActiveVoiceCall,
  isDesktopPromiseHumanUserEvent,
  maybeCaptureDesktopAssistantPromise,
  maybeCaptureDesktopOwnerPromise,
  maybeRecordDesktopChatTurn,
  quantizeCompanionSnapshotForPluginState,
  reconcileStartupMemoryEvidence,
  recordOwnerChatPromiseThroughStore,
  zeroCompanionContinuousFloats,
  type CompanionPluginStatePayload,
  type CompanionPublishOptions,
} from './index-runtime-helpers.ts'
import {
  COMPANION_PERSONA_STATIC_SECTION_NAME,
  COMPANION_PERSONA_STATIC_SECTION_ORDER,
  CompanionContextCache,
  DEFAULT_AMBIENT_FREEZE_WINDOW_MS,
  buildTutoringSemanticFingerprint,
  renderCompanionPersonaStaticSection,
} from './kv-cache-shield.ts'
import { registerCompanionTools } from './tools.ts'
import { CompanionUiRemote } from './remote.ts'
export { TokenUsageUiRemote } from './token-usage-remote.ts'
import { CompanionGenerationBridge } from './generation.ts'
import { extractSessionBlockText, isAuxiliaryContextUserSource } from './cross-surface-growth-material.ts'
import { CrossSurfaceGrowthCoordinator } from './cross-surface-growth.ts'
import { CompanionLifeScheduler } from './life-scheduler.ts'
import { attachDesktopRhythmTracker, UserRhythmStore } from './user-rhythm-store.ts'
import {
  AttentionArbiter,
  createCompanionKvBackgroundBudgetStorage,
  type AttentionArbiterService,
  type AttentionGateService,
} from './attention-arbiter.ts'
import { readCoreDbPort } from './service-contracts.ts'
import type {
  GrowthMemoryReconcileResult,
  MemoryChangeImpact,
  PersonaTreeNode,
  PersonaTreeQueryResult,
  PersonaTreeView,
} from './persona-tree.ts'
import type {
  CompanionLimits,
  CompanionRecentPetMoment,
  CompanionRelationshipSummary,
  CompanionService,
  CompanionVoiceCommitmentInput,
  StudyPedagogyMode,
} from './types.ts'
import { findIdleRootAgent, isLiveRootAgent, listLiveRootAgents, lruSet, pickDefined } from './shared.ts'
import { installSuperAgentGovernance, type SessionKvCacheStats } from './super-agent-governance.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    avenloAttentionArbiter: AttentionArbiterService
    avenloAttentionGate: AttentionGateService
    avenloCompanion: CompanionService & {
      recordPetInteraction(sessionId: SessionId | null, action: CompanionExtendedPetAction, signal: AbortSignal): Promise<boolean>
      setSilent?(silent: boolean, signal?: AbortSignal): Promise<{ silent: boolean }>
      setVibePreset(preset: CompanionVibePreset, signal?: AbortSignal, options?: { readonly preserveSilent?: boolean }): Promise<void>
      /** 只读推演当前 5 阶段关系成长摘要与里程碑清单。 */
      relationshipSummary(now?: number): CompanionRelationshipSummary
      /** 只读读取 10 分钟内未过期的桌宠互动情绪余韵。 */
      recentPetMoment(now?: number): CompanionRecentPetMoment | undefined
      /** 持久化语音挂断沉淀的口头约定至搭子承诺清单（遵循静默与 promiseEnabled 开关）。 */
      recordVoiceCommitment?(input: CompanionVoiceCommitmentInput, signal?: AbortSignal): Promise<boolean>
      /** 只读读取搭子上下文 KV-Cache 前缀稳定性屏蔽层的命中与抖动抑制遥测。 */
      contextCacheTelemetry(): {
        readonly hits: number
        readonly misses: number
        readonly suppressedJitterRefreshes: number
        readonly hitRate: number
        readonly cachedSessions: number
      }
      /** 只读读取指定会话真实 `cacheReadTokens` 加权 KV-Cache 命中率统计。 */
      kvCacheStats(sessionId: string): SessionKvCacheStats
    }
  }
  interface Events {
    /**
     * Read-only broadcast when structured attention escalations are raised, updated, acknowledged, cleared, or suspended.
     * @param event - Escalation state change summary.
     * @mode emit
     */
    'avenlo/attention-escalation-changed'(event: {
      readonly action: 'raised' | 'updated' | 'acknowledged' | 'cleared' | 'panic-silent-changed'
      readonly sessionId: string | null
      readonly escalationId?: string
      readonly panicSilent: boolean
      readonly count: number
    }): void
    /**
     * Broadcast once when a companion promise transitions from a non-done state to `done`.
     * @param info - Fulfilled promise identifier, source, text, and settlement timestamp.
     * @mode emit
     */
    'avenlo/promise-fulfilled'(info: {
      readonly id: string
      readonly source: string
      readonly text: string
      readonly settledAt: number
    }): void
    /**
     * Broadcast once per stage/milestone advancement when persisted companion state progresses the relationship.
     * @param event - Current relationship stage index/id/label, score, companion days, and unlocked milestone IDs.
     * @mode emit
     */
    'avenlo/companion-relationship-changed'(event: {
      readonly stageId: string
      readonly stageIndex: number
      readonly stageLabel: string
      readonly score: number
      readonly companionDays: number
      readonly unlockedMilestoneIds: readonly string[]
    }): void
  }
}

export type {
  PersonaRecord,
  CompanionStyle,
  UserAddressEntry,
  UserAddressScene,
  GrowthTrait,
  GrowthNodeLayer,
  GrowthStreamKind,
  GrowthEvidenceStatus,
  CompanionSnapshot,
  CompanionService,
  CompanionLimits, CompanionOwnerChatPromiseInput, CompanionVoiceCommitmentInput,
  VitalsState,
  VitalsSnapshot,
  VitalsEvent,
  VitalsChange,
  CompanionAmbientNow,
  CompanionAmbientPromiseItem,
  CompanionAmbientTimelineItem,
  CompanionLearningAnchorInput,
  CompanionLearningHighlight,
  CompanionLearningReactionKind,
  CompanionLearningSignal,
  CompanionRecentPetMoment,
  CompanionRelationshipStageId,
  CompanionRelationshipMilestone,
  CompanionRelationshipSummary,
  CompanionRelationshipChangedEvent,
  CompanionHeroLatestDiary,
  CompanionLifeHeroSnapshot,
  CompanionLifeSchedulerReason,
  CompanionLifeSchedulerStatus,
  CompanionTeachingStyle,
  StudyPedagogyMode,
  StudySourceRef,
  CompanionUserRhythmSummary,
  PersonalTodoCreateInput,
  PersonalTodoPatch,
  PersonalTodoRecord,
} from './types.ts'
export type { CompanionExtendedPetAction, CompanionVibePreset } from './store.ts'
export type { ExpressionContextOptions, ExpressionSnapshotInput } from './context.ts'
export type { LifeCommand, LifeOverview, BodyUpdate, BodyAction, BodyActionOutcome, BodyOverview, CompanionLifestyleView } from './types.ts'
/** Companion部署可配置的状态和成长上限。 */
export type Config = CompanionLimits & {
  /** 是否在会话启动前启用伴侣运行时（默认 `true`；设为 `false` 时零存储、零定时器、零工具注册）。 */
  readonly enabled?: boolean
}
export { CompanionUiRemote } from './remote.ts'
export type {
  CompanionContextCacheOptions,
  CompanionContextCacheResult,
  CompanionContextCacheTelemetry,
  CompanionSemanticFingerprint,
  ExpressionBodyCue,
  ExpressionBodyCueInput,
  ExpressionFingerprintInput,
  StabilizedAmbientPromptView,
  TutoringFingerprintInput,
} from './kv-cache-shield.ts'
export type {
  GrowthMemoryReconcileResult,
  MemoryChangeImpact,
  PersonaTreeNode,
  PersonaTreeQueryResult,
  PersonaTreeView,
}
export type * from './attention-arbiter-types.ts'
export type {
  AmbientLiveContext,
  AmbientPresentationMode,
  BoundaryDecisionReason,
  BoundaryDeliveryAction,
  BoundaryDeliveryEvaluation,
  ReplannableAmbientCandidate,
  ReplannedAmbientQueueResult,
} from './attention-gate-replanner.ts'
export type * from './super-agent-governance.ts'
/** Companion部署可配置的状态和成长上限。 */
export const Config: z<Config> = z.object({
  enabled: z.boolean().default(true),
  maxSnapshotBytes: z.number().step(1).min(512).max(16_384).default(16_384),
  maxGrowthEntries: z.number().step(1).min(1).max(30).default(12),
  maxVisibleGrowthEntries: z.number().step(1).min(1).max(12).default(8),
})
/** Optional companion simulation/lifestyle tools statically omitted from default `super-agent` sessions. */
export const SUPER_AGENT_PRUNED_COMPANION_TOOLS: ReadonlySet<string> = new Set([
  'avenlo_companion_growth',
  'avenlo_companion_mood',
  'avenlo_companion_vitals',
  'avenlo_companion_life',
  'avenlo_companion_body',
])

function bindContextTargetMethod(value: unknown, target: object): unknown {
  if (typeof value !== 'function') return value
  const fn = value as (this: object, ...args: unknown[]) => unknown
  return (...args: unknown[]): unknown => fn.call(target, ...args)
}

function scopeCompanionToolRegistration(owner: Context, excluded: ReadonlySet<string>): Context {
  if (excluded.size === 0) return owner
  const baseTools = owner.tools
  const registerTool: Context['tools']['register'] = (definition) => {
    if (excluded.has(definition.name)) return () => {}
    return baseTools.register(definition)
  }
  const filteredTools = new Proxy(baseTools, {
    get(target, prop) {
      if (prop === 'register') return registerTool
      return bindContextTargetMethod(Reflect.get(target, prop, target), target)
    },
  })
  return new Proxy(owner, {
    get(target, prop) {
      if (prop === 'tools') return filteredTools
      const value: unknown = Reflect.get(target, prop, target)
      if (prop === 'get' || prop === 'effect' || prop === 'inject' || prop === 'on') {
        return bindContextTargetMethod(value, target)
      }
      return value
    },
  })
}

export const name = 'avenlo-companion'
export const inject = ['pluginState', 'systemPrompt']

/**
 * Resolve per-session study pedagogy mode solely from the session's `agentPreset`,
 * guaranteeing zero pedagogy prompt injection in ordinary coding or chat sessions.
 * @param agentPreset - Recorded preset id on the session header.
 * @returns `'gentle-scaffold'` for `study-scaffold`, `'strict-socratic'` for `study-socratic`, otherwise `'off'`.
 */
export function resolveStudyModeForAgentPreset(agentPreset: string | undefined): StudyPedagogyMode {
  if (agentPreset === 'study-scaffold') return 'gentle-scaffold'
  if (agentPreset === 'study-socratic') return 'strict-socratic'
  return 'off'
}

/** 打开唯一的人设拥有者，并为领取中的任务注册动态上下文。 */
export async function apply(ctx: Context, config: Config = {}): Promise<void> {
  if (config.enabled === false) {
    ctx.logger.debug('avenlo-companion: disabled by config; skipping store, timers, and tool registration')
    return
  }
  const { enabled: _enabled, ...limits } = config
  const lifetime = new AbortController()
  ctx.effect(() => () => { lifetime.abort(new Error('avenlo-companion disposed')) })
  const governance = installSuperAgentGovernance(ctx)
  const coreDbPath = dshHomePath('avenlo', 'avenlo-core.sqlite')
  const sharedCoreDb = readCoreDbPort(ctx)
  const store = await CompanionStore.open(coreDbPath, limits, sharedCoreDb === undefined ? undefined : { coreDb: sharedCoreDb })
  store.setPromiseFulfilledListener((info) => {
    try {
      ctx.emit('avenlo/promise-fulfilled', info)
    } catch (emitError: unknown) {
      ctx.logger.debug('companion: emit promise-fulfilled skipped: %s', emitError)
    }
  })
  ctx.effect(() => () => { store.setPromiseFulfilledListener(undefined) })
  ctx.inject(['avenloCoreDb'], (dbScope) => {
    const port = readCoreDbPort(dbScope)
    if (port !== undefined && store.coreDb().attachExternalPort(port)) {
      dbScope.effect(() => () => { store.coreDb().detachExternalPort(port) })
    }
  })
  const rhythmStore = await UserRhythmStore.open(store.coreDb(), {
    onError: (error: unknown) => {
      ctx.logger.debug('companion: user rhythm persistence warning: %s', error)
    },
  })
  const attentionArbiter = new AttentionArbiter({
    maxDailyNotices: 8,
    minGapMs: 12 * 60_000,
    isSilent: () => store.silent(),
    readProactivity: () => store.proactivity(),
    hasActiveCall: () => hasActiveVoiceCall(ctx),
    backgroundBudgetStorage: createCompanionKvBackgroundBudgetStorage(store.coreDb()),
    onEscalationChanged: (event) => {
      try {
        ctx.emit('avenlo/attention-escalation-changed', event)
      } catch (emitError) {
        ctx.logger.debug('companion: attention escalation listener failed: %s', emitError)
      }
    },
    onWakeupError: (taskId, error) => {
      ctx.logger.warn('companion: attention arbiter wakeup task %s failed: %s', taskId, error)
    },
  })
  const crossSurfaceGrowthRef: { current?: CrossSurfaceGrowthCoordinator } = {}
  const stopRhythmTracker = attachDesktopRhythmTracker(ctx, rhythmStore, () => store.silent(), lifetime.signal, (snap) => {
    const signal = extractArbiterFocusFromPulse(snap)
    if (signal === undefined) return
    const prevFocus = attentionArbiter.getFocusLevel()
    const nextFocus = attentionArbiter.updateFocusSignal(signal)
    if (
      (prevFocus === 'L0_CODING_FLOW' || prevFocus === 'DND_OR_CALL')
      && nextFocus !== 'L0_CODING_FLOW'
      && nextFocus !== 'DND_OR_CALL'
    ) {
      void crossSurfaceGrowthRef.current?.syncQqTurnsAndMaybeAutoEvolve()
    }
  })
  ctx.effect(() => async () => {
    stopRhythmTracker()
    attentionArbiter.dispose()
    await rhythmStore.dispose()
    await store.flushLearningHighlights().catch((error: unknown) => {
      ctx.logger.warn('companion: failed to flush learning highlights on dispose: %s', error)
    })
    await store.idle()
    store.dispose()
  })
  const generation = new CompanionGenerationBridge(ctx, store, lifetime.signal, {
    readUserRhythm: targetDate => rhythmStore.summarizeForTarget(targetDate),
  })
  ctx.effect(() => () => { generation.dispose() })
  const publishTarget: { current?: () => void } = {}
  const crossSurfaceGrowth = new CrossSurfaceGrowthCoordinator(ctx, store, lifetime.signal, () => {
    publishTarget.current?.()
  }, { arbiter: attentionArbiter })
  crossSurfaceGrowthRef.current = crossSurfaceGrowth
  ctx.effect(() => () => { crossSurfaceGrowth.dispose() })
  const scheduler = new CompanionLifeScheduler(ctx, store, generation, lifetime.signal, () => {
    publishTarget.current?.()
  }, {
    arbiter: attentionArbiter,
    onBackgroundGrowthSync: () => crossSurfaceGrowth.syncQqTurnsAndMaybeAutoEvolve(),
    readUserRhythm: targetDate => rhythmStore.summarizeForTarget(targetDate),
  })
  store.setLifeSchedulerStatusReader(nowMs => scheduler.status(nowMs))
  ctx.effect(() => async () => { store.setLifeSchedulerStatusReader(undefined); await scheduler.dispose() })
  const contextCache = new CompanionContextCache()
  const sharedMemoryReader = createSharedMemoryCountReader(ctx, store.coreDb())
  ctx.effect(() => () => { sharedMemoryReader.dispose() })
  store.setRelationshipChangedListener((event) => {
    emitRelationshipChanged(ctx, event)
  }, now => sharedMemoryReader.read(now))
  ctx.effect(() => () => { store.setRelationshipChangedListener(undefined) })
  const expressionRenderer = createExpressionContextRenderer({
    ctx,
    store,
    contextCache,
    readSharedMemoryCount: now => sharedMemoryReader.read(now),
  })
  const evictExpressionSession = (sessionId: SessionId): void => { expressionRenderer.evict(sessionId) }
  const clearExpressionSessions = (): void => { expressionRenderer.clear() }
  ctx.effect(() => () => { clearExpressionSessions() })
  const isCompanionEnabledPreset = (agentPreset: string | undefined): boolean =>
    isAvenloCompanionCapablePreset(agentPreset)
  const isLiveCompanionRoot = (agent: Agent | undefined): agent is Agent =>
    isLiveRootAgent(ctx, agent) && isCompanionEnabledPreset(agent.session.header.agentPreset)
  const handle = ctx.pluginState.register('avenlo-companion', {
    scope: { kind: 'global' },
    rootsOnly: true,
    maxBytes: store.maxSnapshotBytes,
  })
  const postures = new Map<Agent, DomainHandle>()
  const postureSerialized = new Map<Agent, string>()
  let lastPluginStateJson: string | undefined
  let lastPublishedPayload: CompanionPluginStatePayload | undefined
  let lastPublishedStructureJson: string | undefined
  let lastPassivePublishKey: string | undefined
  const remote: { current?: CompanionUiRemote } = {}
  const publish = (changed = true, options?: CompanionPublishOptions) => {
    lifetime.signal.throwIfAborted()
    if (!changed && lastPublishedPayload !== undefined) {
      const rev = store.contextRevisions()
      const nowBucket = Math.floor(Date.now() / DEFAULT_AMBIENT_FREEZE_WINDOW_MS)
      const passiveKey = [
        rev.persona, rev.mood, rev.life,
        store.moodEnabled(), store.silent(), store.proactivity(),
        postures.size, nowBucket,
      ].join(':')
      if (passiveKey === lastPassivePublishKey) return
      lastPassivePublishKey = passiveKey
    } else {
      lastPassivePublishKey = undefined
    }
    const snapshot = quantizeCompanionSnapshotForPluginState(store.snapshot())
    let payload: CompanionPluginStatePayload
    if (store.moodEnabled()) {
      // Preserve the field order already recorded in model request prefixes.
      payload = snapshot
    } else {
      const { mood: _mood, ...withoutMood } = snapshot
      payload = withoutMood
    }
    // 剥离与 persona.style.proactivity / <companion_expression> 重复的顶层 silent/proactivity，保留单测依赖的 mood 与 persona.style。
    const { silent: _silent, proactivity: _proactivity, ...wirePayload } = payload
    const nextJson = JSON.stringify(wirePayload)
    const structureJson = JSON.stringify(zeroCompanionContinuousFloats(payload))
    // 只要离散结构（人设、开关、可见成长、离散心情档位、体感阈值提示）未发生跃迁且非显式状态写入工具，
    // 绝不因 0.01 连续浮点漂移（如高频微桌宠点击或自然时间衰减）改写全局 pluginState，保护并发根会话 KV-Cache。
    const floatDriftOnly = options?.forcePluginState !== true
      && lastPublishedPayload !== undefined
      && structureJson === lastPublishedStructureJson
    if (nextJson !== lastPluginStateJson && !floatDriftOnly) {
      lastPluginStateJson = nextJson
      lastPublishedPayload = payload
      lastPublishedStructureJson = structureJson
      handle.write(wirePayload)
    }
    for (const [agent, posture] of postures) {
      const value = store.postureFor(agent.session.id)
      if (value !== undefined) {
        const nextPostureJson = JSON.stringify(value)
        if (nextPostureJson !== postureSerialized.get(agent)) {
          postureSerialized.set(agent, nextPostureJson)
          posture.write(value)
        }
      }
    }
    if (changed) {
      void scheduler.sync().catch((error: unknown) => {
        ctx.logger.warn('companion: failed to sync optional life schedules: %s', error)
      })
      remote.current?.changed()
    }
  }
  publishTarget.current = () => {
    if (!lifetime.signal.aborted) {
      publish()
    }
  }
  const activeChatTurns = new Set<string>()
  const humanPromiseTurns = new Set<string>()
  const latestUserTextBySession = new Map<SessionId, string>()
  ctx.effect(() => {
    const offPanic = ctx.on('avenlo/panic-silent', (silent) => { attentionArbiter.setPanicSilent(silent) }, { global: true })
    const offSilent = ctx.on('avenlo/silent-changed', (silent) => {
      if (!silent) attentionArbiter.setPanicSilent(false)
      else attentionArbiter.rescheduleWakeups()
    }, { global: true })
    const offClaimed = ctx.on('agent/inbox/claimed', ({ agent, message }) => {
      if (message.source.kind !== 'user') return
      const text = extractSessionBlockText(message.content)
      if (text.length > 0) lruSet(latestUserTextBySession, agent.session.id, text, 128)
      else latestUserTextBySession.delete(agent.session.id)
    }, { global: true })
    const offPromiseFulfilled = ctx.on('avenlo/promise-fulfilled', (info) => {
      if (lifetime.signal.aborted) return
      const text = info.text.trim()
      if (text.length === 0) return
      const chars = Array.from(text)
      const clipped = chars.length > 60 ? `${chars.slice(0, 60).join('')}…` : text
      void attentionArbiter.dispatchProactiveDelivery({
        eventKey: `promise_fulfilled:${info.id}`,
        category: 'promise_fulfilled',
        text: `真棒，这个约定兑现啦：「${clipped}」`,
        nowMs: info.settledAt,
      }).catch((deliveryError: unknown) => {
        ctx.logger.debug('companion: promise-fulfilled notice delivery skipped: %s', deliveryError)
      })
    }, { global: true })
    const offSessionEvent = ctx.on('session/event', (session, event) => {
      if (event.type === 'turn/start') {
        activeChatTurns.add(session.id)
        humanPromiseTurns.delete(session.id)
        attentionArbiter.updateFocusSignal({ activeChatTurn: true, lastChatActivityAt: event.time })
      } else if (event.type === 'turn/end') {
        activeChatTurns.delete(session.id)
        humanPromiseTurns.delete(session.id)
        attentionArbiter.updateFocusSignal({ activeChatTurn: activeChatTurns.size > 0, lastChatActivityAt: event.time })
      } else if (event.type === 'user/message') {
        if (event.data.source.kind === 'user') {
          const text = extractSessionBlockText(event.data.content)
          if (text.length > 0) lruSet(latestUserTextBySession, session.id, text, 128)
          else latestUserTextBySession.delete(session.id)
        }
        if (isDesktopPromiseHumanUserEvent(event)) humanPromiseTurns.add(session.id)
        else if (!isAuxiliaryContextUserSource(event.data.source)) humanPromiseTurns.delete(session.id)
        maybeRecordDesktopChatTurn({ ctx, store, session, event, signal: lifetime.signal, onRecorded: () => { store.refreshFromCoreDb('companion'); remote.current?.changed() } })
        maybeCaptureDesktopOwnerPromise({ ctx, store, session, event, signal: lifetime.signal, onRecorded: () => { publish(); emitCompanionUpdated(ctx, 'life') } })
      } else if (event.type === 'assistant/message' && humanPromiseTurns.has(session.id)) {
        maybeCaptureDesktopAssistantPromise({ ctx, store, session, event, signal: lifetime.signal, onRecorded: () => { publish(); emitCompanionUpdated(ctx, 'life') } })
      }
    }, { global: true })
    let lastDomainPersonaRev = store.contextRevisions().persona
    let lastDomainLifeRev = store.contextRevisions().life
    const offDomain = store.coreDb().subscribeDomainChanged((event) => {
      if (lifetime.signal.aborted) return
      if (event.domain === 'qq') {
        store.refreshFromCoreDb('qq')
        publish()
        emitCompanionUpdated(ctx, 'life')
        return
      }
      if (event.domain === 'memory' || event.domain === 'commitments') {
        if (event.domain === 'memory') sharedMemoryReader.invalidate()
        const refreshed = store.refreshFromCoreDb(event.domain)
        const rev = store.contextRevisions()
        const changed = refreshed || (event.domain === 'memory' ? rev.persona !== lastDomainPersonaRev : rev.life !== lastDomainLifeRev)
        lastDomainPersonaRev = rev.persona
        lastDomainLifeRev = rev.life
        if (changed) {
          publish()
          emitCompanionUpdated(ctx, event.domain === 'memory' ? 'growth' : 'life')
        }
      }
    })
    const offMemoryChanged = PluginState.subscribeAvenloMemoryChanged(ctx, (detail) => {
      sharedMemoryReader.invalidate()
      if (lifetime.signal.aborted) return
      const refreshed = store.refreshFromCoreDb('memory')
      const rev = store.contextRevisions()
      const refreshedFromCascade = refreshed || rev.persona !== lastDomainPersonaRev
      lastDomainPersonaRev = rev.persona
      void store.reconcileMemoryChange(detail, { signal: lifetime.signal }).then((outcome) => {
        if (lifetime.signal.aborted) return
        lastDomainPersonaRev = store.contextRevisions().persona
        if (refreshedFromCascade || outcome.changedIds.length > 0) {
          publish()
          emitCompanionUpdated(ctx, 'growth')
        }
      }).catch((error: unknown) => {
        ctx.logger.warn('companion: reconcileMemoryChange failed: %s', error)
      })
    }, { global: true })
    return () => {
      offPanic()
      offSilent()
      offClaimed()
      offPromiseFulfilled()
      offSessionEvent()
      offDomain()
      offMemoryChanged()
      humanPromiseTurns.clear()
      latestUserTextBySession.clear()
      if (activeChatTurns.size > 0) {
        activeChatTurns.clear()
        attentionArbiter.updateFocusSignal({ activeChatTurn: false })
      }
    }
  })
  const triggerStartupReconcile = () => {
    if (lifetime.signal.aborted) return
    void reconcileStartupMemoryEvidence({
      ctx,
      store,
      signal: lifetime.signal,
      onChanged: () => {
        if (lifetime.signal.aborted) return
        publish()
        emitCompanionUpdated(ctx, 'growth')
      },
    }).catch((error: unknown) => {
      if (!lifetime.signal.aborted) {
        ctx.logger.warn('companion: startup memory evidence reconcile failed: %s', error)
      }
    })
  }
  ctx.inject(['avenloMemoryContext'], (memoryScope) => {
    memoryScope.effect(() => {
      triggerStartupReconcile()
      return () => {}
    })
  })
  ctx.provide('avenloAttentionArbiter', attentionArbiter)
  ctx.provide('avenloAttentionGate', attentionArbiter)
  ctx.provide('avenloCompanion', {
    snapshot: () => store.snapshot(),
    snapshotFor: (sessionId: string) => store.snapshot(sessionId as SessionId),
    silent: () => store.silent(),
    proactivity: () => store.proactivity(),
    ambientNow: (sessionId?: string, now?: number) => store.ambientNow(sessionId, now),
    relationshipSummary: (now?: number) => {
      const safeNow = now ?? Date.now()
      return store.relationshipSummary(safeNow, sharedMemoryReader.read(safeNow))
    },
    recentPetMoment: (now?: number) => store.getRecentPetMoment(now),
    anger: (now?: number) => store.currentAnger(now),
    moodLabel: (now?: number) => store.settledMoodLabelForService(now),
    bodyOverview: (month: string, day: string, now?: number) => store.bodyOverview(month, day, now),
    lifeOverview: (day: string) => store.lifeOverview(day),
    async generateLifeSilently(kind, date, signal) {
      const combined = AbortSignal.any([lifetime.signal, signal])
      combined.throwIfAborted()
      const preferredAgent = findIdleRootAgent(ctx)
      const result = await generation.generateSilently(kind, date, combined, pickDefined({ preferredAgent }))
      publish()
      return result
    },
    async setSilent(silent, signal) {
      const combined = signal === undefined ? lifetime.signal : AbortSignal.any([lifetime.signal, signal])
      combined.throwIfAborted()
      const prevPreset = store.currentVibePreset()
      const prevProactivity = store.proactivity()
      await store.setSilent(silent, combined)
      publish()
      const committed = store.silent()
      ctx.emit('avenlo/silent-changed', committed)
      if (!committed) ctx.emit('avenlo/panic-silent', false)
      if (!committed && (prevPreset === 'focus-silent' || (prevProactivity === 0 && store.proactivity() !== 0))) emitCompanionUpdated(ctx, 'vibe')
      return { silent: committed }
    },
    async setVibePreset(preset, signal, options) {
      const combined = signal === undefined ? lifetime.signal : AbortSignal.any([lifetime.signal, signal])
      combined.throwIfAborted()
      await store.setVibePreset(preset, combined, options)
      publish()
      emitCompanionUpdated(ctx, 'vibe')
    },
    async recordPetInteraction(sessionId, action, signal) {
      const combined = AbortSignal.any([lifetime.signal, signal])
      combined.throwIfAborted()
      const notifyIfCommitted = (recorded: boolean): void => {
        if (!recorded) return
        publish()
        const specKind = PET_INTERACTION_SPECS[action].kind
        emitCompanionUpdated(ctx, specKind === 'mood' ? 'mood' : 'vitals')
      }
      if (sessionId === null) {
        const recorded = await store.recordPetInteraction(null, action, () => !combined.aborted, combined)
        notifyIfCommitted(recorded)
        return recorded
      }
      const agent = listLiveRootAgents(ctx).find(root => root.session.id === sessionId)
      if (agent === undefined) return false
      const live = () => isLiveRootAgent(ctx, agent)
        && ctx.get('sessions')?.get(sessionId) === agent.session
      const recorded = await store.recordPetInteraction(sessionId, action, live, combined)
      notifyIfCommitted(recorded)
      return recorded
    },
    learningSignalFor: (sessionId: string, now?: number) => store.getLearningSignal(sessionId as SessionId, now),
    learningTrailFor: (sessionId: string, now?: number) => store.getLearningTrail(sessionId as SessionId, now),
    learningHighlights: () => store.getLearningHighlights(),
    teachingStyle: () => store.getTeachingStyle(),
    async setTeachingStyle(style, signal) {
      const combined = signal === undefined ? lifetime.signal : AbortSignal.any([lifetime.signal, signal])
      combined.throwIfAborted()
      await store.setTeachingStyle(style, combined)
      publish()
      emitCompanionUpdated(ctx, 'persona')
    },
    studyMode: () => store.studyMode(),
    async setStudyMode(mode, signal) {
      const combined = signal === undefined ? lifetime.signal : AbortSignal.any([lifetime.signal, signal])
      combined.throwIfAborted()
      await store.setStudyMode(mode, combined)
      publish()
      emitCompanionUpdated(ctx, 'persona')
    },
    async recordVoiceCommitment(input, signal) {
      const combined = signal === undefined ? lifetime.signal : AbortSignal.any([lifetime.signal, signal])
      if (combined.aborted || store.silent() || store.proactivity() === 0) return false
      try {
        const recorded = await store.recordVoiceCommitment(input, combined)
        if (recorded) {
          publish()
          emitCompanionUpdated(ctx, 'life')
        }
        return recorded
      } catch (error: unknown) {
        if (error instanceof TypeError || error instanceof ReferenceError || error instanceof SyntaxError) throw error
        ctx.logger.warn('companion: recordVoiceCommitment failed: %s', error)
        return false
      }
    },
    recordOwnerChatPromise: (input, signal) => recordOwnerChatPromiseThroughStore({
      ctx, store, lifetime: lifetime.signal, input, signal, onRecorded: () => { publish(); emitCompanionUpdated(ctx, 'life') },
    }),
    personaTree: () => store.personaTree(),
    queryPersonaTree: (query: string, maxNodes?: number) => store.queryPersonaTree(query, maxNodes),
    contextCacheTelemetry: () => contextCache.telemetry(),
    kvCacheStats: (sessionId: string) => governance.kvCache.getSessionCacheStats(sessionId),
  })
  publish(false)
  remote.current = new CompanionUiRemote(
    ctx, store, lifetime.signal, publish, generation, scheduler, now => sharedMemoryReader.read(now), rhythmStore, crossSurfaceGrowth,
  )
  ctx.on('agent/request', async ({ agent, signal }, next) => {
    const result = await next()
    signal.throwIfAborted()
    if (
      !isCompanionEnabledPreset(agent.session.header.agentPreset)
      || !isLiveRootAgent(ctx, agent)
    ) return result
    publish(false)
    return result
  }, { global: true })
  await ctx.inject(['agents', 'tools'], async (scope) => {
    const installed = new Map<Agent, ReturnType<Context['inject']>>()
    const isScopeLiveRoot = (agent: Agent | undefined): agent is Agent => isLiveRootAgent(scope, agent)
    const install = (agent: Agent): ReturnType<Context['inject']> | undefined => {
      if (!isScopeLiveRoot(agent)) return undefined
      if (!isCompanionEnabledPreset(agent.session.header.agentPreset)) return undefined
      const existing = installed.get(agent)
      if (existing !== undefined) return existing
      const fiber = agent.ctx.inject(['tools', 'systemPrompt'], async (owner) => {
        owner.effect(() => async () => {
          postures.get(agent)?.clear()
          postures.delete(agent)
          postureSerialized.delete(agent)
          if (installed.get(agent) === fiber) {
            installed.delete(agent)
          }
          evictExpressionSession(agent.session.id)
          await store.detachSession(agent.session.id)
        })
        // Register all 5 companion prompt sections/contexts,
        // session posture handle, and all companion tools synchronously before any await
        // so the tool table and prompt layers are frozen before step 1 begins.
        owner.systemPrompt.section({
          name: COMPANION_PERSONA_STATIC_SECTION_NAME,
          order: COMPANION_PERSONA_STATIC_SECTION_ORDER,
          interpolate: false,
          text: (context) => {
            if (!isLiveCompanionRoot(context.agent)) return ''
            return renderCompanionPersonaStaticSection()
          },
        })
        owner.systemPrompt.section({
          name: 'avenlo-companion:tutoring-affect-guide',
          order: 350,
          interpolate: false,
          text: (context) => {
            if (!isLiveCompanionRoot(context.agent)) return ''
            return renderTutoringAffectGuide()
          },
        })
        owner.systemPrompt.context({
          name: 'avenlo-companion:tutoring-affect',
          order: 238,
          required: true,
          interpolate: false,
          text: (context) => {
            const target = context.agent
            if (!isLiveCompanionRoot(target)) return ''
            const now = Date.now()
            const sessionId = target.session.id
            const learningTrail = store.getLearningTrail(sessionId, now)
            const teachingStyle = store.getTeachingStyle()
            const studyMode = resolveStudyModeForAgentPreset(target.session.header.agentPreset)
            const revisions = store.contextRevisions(sessionId)
            const fingerprint = buildTutoringSemanticFingerprint({
              teachingStyle,
              studyMode,
              learningTrailRevision: revisions.learningTrail,
              learningTrail,
              now,
            })
            return contextCache.getOrRenderTutoring(
              sessionId,
              fingerprint,
              now,
              () => renderTutoringAffectDynamicContext(learningTrail, teachingStyle, now, studyMode),
            ).text
          },
        })
        owner.systemPrompt.context({
          name: 'avenlo-companion:expression',
          order: 239,
          required: true,
          interpolate: false,
          text: (context) => {
            const target = context.agent
            if (!isLiveCompanionRoot(target)) return ''
            const userText = latestUserTextBySession.get(target.session.id) ?? ''
            const engineeringLeanMode = target.session.header.agentPreset === 'super-agent'
              && isPureEngineeringTurnText(userText)
            return expressionRenderer.renderForSession(target.session.id, Date.now(), { engineeringLeanMode, userText })
          },
        })
        owner.systemPrompt.context({
          name: 'avenlo-companion:task',
          order: 240,
          required: true,
          interpolate: false,
          text: context => context.agent === undefined
            ? ''
            : generation.renderContext(context.agent, context.signal ?? lifetime.signal),
        })
        const posture = ctx.pluginState.register('avenlo-companion-posture', {
          scope: { kind: 'session', id: agent.session.id }, maxBytes: store.maxSnapshotBytes,
        })
        postures.set(agent, posture)
        const toolOwner = agent.session.header.agentPreset === 'super-agent'
          ? scopeCompanionToolRegistration(owner, SUPER_AGENT_PRUNED_COMPANION_TOOLS)
          : owner
        registerCompanionTools(toolOwner, agent, store, publish, lifetime.signal, generation, (kind) => {
          emitCompanionUpdated(ctx, kind)
        })
        await store.attachSession(agent.session.id)
        owner.fiber.assertActive()
        lifetime.signal.throwIfAborted()
        if (!isScopeLiveRoot(agent) || installed.get(agent) !== fiber) {
          return
        }
        publish()
      })
      installed.set(agent, fiber)
      return fiber
    }
    scope.on('agent/created', async ({ agent }) => { await install(agent) })
    scope.on('agent/disposed', ({ agent }) => {
      humanPromiseTurns.delete(agent.session.id)
      latestUserTextBySession.delete(agent.session.id)
      if (activeChatTurns.delete(agent.session.id)) {
        attentionArbiter.updateFocusSignal({ activeChatTurn: activeChatTurns.size > 0 })
      }
      const fiber = installed.get(agent)
      installed.delete(agent)
      postures.get(agent)?.clear()
      postures.delete(agent)
      postureSerialized.delete(agent)
      evictExpressionSession(agent.session.id)
      void store.detachSession(agent.session.id).catch((error: unknown) => {
        scope.logger.debug('companion: detachSession skipped on agent dispose: %s', error)
      })
      if (fiber !== undefined) {
        void Promise.resolve(fiber.dispose()).catch((error: unknown) => {
          scope.logger.warn('companion: failed to dispose the agent scope: %s', error)
        })
      }
    })
    scope.on('session/disposed', (session) => {
      humanPromiseTurns.delete(session.id)
      latestUserTextBySession.delete(session.id)
      if (activeChatTurns.delete(session.id)) {
        attentionArbiter.updateFocusSignal({ activeChatTurn: activeChatTurns.size > 0 })
      }
      evictExpressionSession(session.id)
    })
    scope.effect(() => async () => {
      const fibers = [...installed.values()]
      installed.clear()
      await Promise.all(fibers.map(fiber => fiber.dispose()))
      postures.clear()
      postureSerialized.clear()
      clearExpressionSessions()
      await store.idle()
    })
    for (const agent of scope.agents.list()) await install(agent)
  })
}
