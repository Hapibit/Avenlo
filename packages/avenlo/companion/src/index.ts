/** Host 拥有全局搭子投影，根会话只另登记自己的表达姿态；单一权威数据库为 `avenlo-core.sqlite`。 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-plugin-state'
import type {} from '@deepseek-ai/dsh-tools'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import type { DomainHandle } from '@deepseek-ai/dsh-plugin-state'
import { CompanionStore } from './store.ts'
import type { CompanionExtendedPetAction, CompanionVibePreset } from './store.ts'
import { PET_INTERACTION_SPECS } from './body-action-transition.ts'
import { emitCompanionUpdated } from './events.ts'
import {
  renderExpressionContext,
  renderTutoringAffectDynamicContext,
  renderTutoringAffectGuide,
} from './context.ts'
import {
  createSharedMemoryCountReader,
  extractArbiterFocusFromPulse,
  hasActiveVoiceCall,
  isPersonalHistoryIsolatedLens,
  PLUGIN_STATE_CURRENT_CONTEXT_NAME,
  PLUGIN_STATE_CURRENT_CONTEXT_ORDER,
  quantizeCompanionSnapshotForPluginState,
  readGlobalPluginStateText,
  readMemorySessionLens,
  readSanitizedDesktopPulse,
  reconcileStartupMemoryEvidence,
  redactIncognitoCompanionPluginStateText,
  zeroCompanionContinuousFloats,
  type CompanionMemoryLens,
  type CompanionPluginStatePayload,
  type CompanionPublishOptions,
} from './index-runtime-helpers.ts'
import {
  COMPANION_PERSONA_STATIC_SECTION_NAME,
  COMPANION_PERSONA_STATIC_SECTION_ORDER,
  CompanionContextCache,
  DEFAULT_AMBIENT_FREEZE_WINDOW_MS,
  buildExpressionSemanticFingerprint,
  buildTutoringSemanticFingerprint,
  renderCompanionPersonaStaticSection,
  summarizeBodyCue,
} from './kv-cache-shield.ts'
import { registerCompanionTools } from './tools.ts'
import { CompanionUiRemote } from './remote.ts'
import { CompanionGenerationBridge } from './generation.ts'
import { CrossSurfaceGrowthCoordinator } from './cross-surface-growth.ts'
import { CompanionLifeScheduler } from './life-scheduler.ts'
import { attachDesktopRhythmTracker, UserRhythmStore } from './user-rhythm-store.ts'
import {
  AttentionArbiter,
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
} from './types.ts'
import { findIdleRootAgent, isLiveRootAgent, lruSet, pickDefined } from './shared.ts'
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
     * Broadcast global panic silence so active voice calls and computer observation revoke immediately.
     * @param silent - Effective global panic silence flag (`true` when panic mute engages).
     * @mode emit
     */
    'avenlo/panic-silent'(silent: boolean): void
    /**
     * Broadcast explicit companion silence toggle changes committed by the owner.
     * @param silent - Effective explicit silence flag (`true` when muted, `false` when unmuted).
     * @mode emit
     */
    'avenlo/silent-changed'(silent: boolean): void
    /**
     * Broadcast when an opt-in scheduled companion diary or dayplan commits cleanly.
     * @param info - Committed root Session identity and generated artifact kind.
     * @mode emit
     */
    'avenlo/companion-life-generated'(info: { sessionId: string; kind: 'diary' | 'dayplan' }): void
    /**
     * Broadcast after committed companion persona, mood, growth, vibe, vitals, or learning updates.
     * @param detail - Updated domain kind (`persona` | `mood` | `growth` | `vibe` | `vitals` | `learning`).
     * @mode emit
     */
    'avenlo/companion-updated'(detail: { readonly kind: string }): void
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
     * Listen for committed objective memory invalidations/replacements from `avenlo-memory`
     * to automatically demote or flag dependent DualMem subjective insights & PersonaTree nodes.
     * @param detail - Memory invalidation kind and optional affected memory IDs.
     * @mode emit
     */
    'avenlo/memory-changed'(detail: {
      readonly kind: 'forget' | 'correct' | 'undo' | 'revert'
      readonly affectedIds?: readonly string[]
    }): void
  }
}

export {
  isPersonalHistoryIsolatedLens,
  quantizeCompanionSnapshotForPluginState,
  readMemorySessionLens,
  redactIncognitoCompanionPluginStateText,
} from './index-runtime-helpers.ts'
export {
  RECENT_VOICE_RESOLUTION_WINDOW_MS,
  extractVoiceCommitmentCoreStem,
  matchesVoiceCommitmentIntent,
  normalizeCommitmentKey,
  normalizeVoiceCommitmentText,
  shouldSuppressVoiceCommitment,
} from './voice-commitment.ts'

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
  CompanionLimits,
  VitalsState,
  VitalsSnapshot,
  VitalsEvent,
  VitalsChange,
  CompanionAmbientNow,
  CompanionAmbientPromiseItem,
  CompanionAmbientTimelineItem,
  CompanionLearningHighlight,
  CompanionLearningReactionKind,
  CompanionLearningSignal,
  CompanionRecentPetMoment,
  CompanionRelationshipStageId,
  CompanionRelationshipMilestone,
  CompanionRelationshipSummary,
  CompanionHeroLatestDiary,
  CompanionLifeHeroSnapshot,
  CompanionLifeSchedulerReason,
  CompanionLifeSchedulerStatus,
  CompanionTeachingStyle,
  CompanionUserRhythmSummary,
  PersonalTodoCreateInput,
  PersonalTodoPatch,
  PersonalTodoRecord,
} from './types.ts'
export type { CompanionExtendedPetAction, CompanionVibePreset } from './store.ts'
export type { ExpressionContextOptions, ExpressionSnapshotInput } from './context.ts'
export type { LifeCommand, LifeOverview, BodyUpdate, BodyAction, BodyActionOutcome, BodyOverview, CompanionLifestyleView } from './types.ts'
/** Companion部署可配置的状态和成长上限。 */
export type Config = CompanionLimits
export { CompanionUiRemote } from './remote.ts'
export {
  AttentionArbiter,
  AttentionGate,
  evaluateBoundaryDelivery,
  isReasoningModelBlockedForBackground,
  replanAmbientQueue,
} from './attention-arbiter.ts'
export {
  COMPANION_CORE_DB_FILENAME,
  CompanionCoreDb,
  closeAllCompanionCoreDbs,
  closeCompanionCoreDb,
  openCompanionCoreDb,
  resolveCompanionCoreDbPath,
} from './core-db-client.ts'
export {
  COMPANION_PERSONA_STATIC_SECTION_NAME,
  COMPANION_PERSONA_STATIC_SECTION_ORDER,
  CompanionContextCache,
  DEFAULT_AMBIENT_BUCKET_MINUTES,
  DEFAULT_AMBIENT_FREEZE_WINDOW_MS,
  DEFAULT_MAX_CACHED_SESSIONS,
  bucketClockMinutes,
  buildExpressionSemanticFingerprint,
  buildTutoringSemanticFingerprint,
  canonicalJsonStringify,
  canonicalizeDuePromises,
  canonicalizeJsonValue,
  canonicalizeStringSet,
  classifyMoodLevel,
  renderCompanionPersonaStaticSection,
  stabilizeAmbientForPrompt,
  summarizeBodyCue,
} from './kv-cache-shield.ts'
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
export {
  buildPersonaTree,
  queryPersonaTree,
  reconcileGrowthWithMemoryChange,
  selectActiveSubjectiveInsights,
} from './persona-tree.ts'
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
export * from './super-agent-governance.ts'
/** Companion部署可配置的状态和成长上限。 */
export const Config: z<Config> = z.object({
  maxSnapshotBytes: z.number().step(1).min(512).max(16_384).default(16_384),
  maxGrowthEntries: z.number().step(1).min(1).max(30).default(12),
  maxVisibleGrowthEntries: z.number().step(1).min(1).max(12).default(8),
})
export const name = 'avenlo-companion'
export const inject = ['pluginState', 'systemPrompt']

/** 打开唯一的人设拥有者，并为领取中的任务注册动态上下文。 */
export async function apply(ctx: Context, config: Config = {}): Promise<void> {
  const lifetime = new AbortController()
  ctx.effect(() => () => { lifetime.abort(new Error('avenlo-companion disposed')) })
  const governance = installSuperAgentGovernance(ctx)
  const coreDbPath = dshHomePath('avenlo', 'avenlo-core.sqlite')
  const sharedCoreDb = readCoreDbPort(ctx)
  const store = await CompanionStore.open(coreDbPath, config, sharedCoreDb === undefined ? undefined : { coreDb: sharedCoreDb })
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
  const stopRhythmTracker = attachDesktopRhythmTracker(ctx, rhythmStore, () => store.silent(), lifetime.signal, (snap) => {
    const signal = extractArbiterFocusFromPulse(snap)
    if (signal !== undefined) attentionArbiter.updateFocusSignal(signal)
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
  ctx.effect(() => () => { crossSurfaceGrowth.dispose() })
  const scheduler = new CompanionLifeScheduler(ctx, store, generation, lifetime.signal, () => {
    publishTarget.current?.()
  }, { arbiter: attentionArbiter, onBackgroundGrowthSync: () => crossSurfaceGrowth.syncQqTurnsAndMaybeAutoEvolve() })
  store.setLifeSchedulerStatusReader(nowMs => scheduler.status(nowMs))
  ctx.effect(() => async () => { store.setLifeSchedulerStatusReader(undefined); await scheduler.dispose() })
  const contextCache = new CompanionContextCache()
  const MAX_EXPRESSION_INPUT_CACHE_SESSIONS = 128
  const expressionInputCache = new Map<SessionId, {
    readonly persona: number
    readonly mood: number
    readonly life: number
    readonly lens: CompanionMemoryLens
    readonly sharedMemoryCount: number
    readonly desktopPulseKey: string
    readonly timeBucket: number
    readonly recentPetMomentExpiresAt: number | undefined
    readonly fingerprint: ReturnType<typeof buildExpressionSemanticFingerprint>
    readonly render: () => ReturnType<typeof renderExpressionContext>
  }>()
  const evictExpressionSession = (sessionId: SessionId): void => {
    contextCache.evictSession(sessionId)
    expressionInputCache.delete(sessionId)
  }
  const clearExpressionSessions = (): void => {
    contextCache.clear()
    expressionInputCache.clear()
  }
  ctx.effect(() => () => { clearExpressionSessions() })
  const sharedMemoryReader = createSharedMemoryCountReader(ctx)
  ctx.effect(() => () => { sharedMemoryReader.dispose() })
  const isLiveCompanionRoot = (agent: Agent | undefined): agent is Agent => isLiveRootAgent(ctx, agent)
  ctx.systemPrompt.section({
    name: COMPANION_PERSONA_STATIC_SECTION_NAME,
    order: COMPANION_PERSONA_STATIC_SECTION_ORDER,
    interpolate: false,
    text: (context) => {
      if (!isLiveCompanionRoot(context.agent)) return ''
      return renderCompanionPersonaStaticSection()
    },
  })
  ctx.systemPrompt.section({
    name: 'avenlo-companion:tutoring-affect-guide', order: 350, interpolate: false,
    text: (context) => {
      if (!isLiveCompanionRoot(context.agent)) return ''
      return renderTutoringAffectGuide()
    },
  })
  ctx.systemPrompt.context({
    name: 'avenlo-companion:tutoring-affect', order: 238, required: true, interpolate: false,
    text: (context) => {
      const agent = context.agent
      if (!isLiveCompanionRoot(agent)) return ''
      const now = Date.now()
      const sessionId = agent.session.id
      const learningTrail = store.getLearningTrail(sessionId, now)
      const teachingStyle = store.getTeachingStyle()
      const revisions = store.contextRevisions(sessionId)
      const fingerprint = buildTutoringSemanticFingerprint({
        teachingStyle,
        learningTrailRevision: revisions.learningTrail,
        learningTrail,
        now,
      })
      return contextCache.getOrRenderTutoring(
        sessionId,
        fingerprint,
        now,
        () => renderTutoringAffectDynamicContext(learningTrail, teachingStyle, now),
      ).text
    },
  })
  ctx.systemPrompt.context({
    name: 'avenlo-companion:expression', order: 239, required: true, interpolate: false,
    text: (context) => {
      const agent = context.agent
      if (!isLiveCompanionRoot(agent)) return ''
      const now = Date.now()
      const sessionId = agent.session.id
      const lens = readMemorySessionLens(ctx, sessionId)
      const isPersonalIsolated = isPersonalHistoryIsolatedLens(lens)
      const revisions = store.contextRevisions(sessionId)
      const sharedMemoryCount = isPersonalIsolated ? 0 : sharedMemoryReader.read(now)
      const desktopPulse = readSanitizedDesktopPulse(ctx)
      const desktopPulseKey = desktopPulse === undefined ? '' : `${desktopPulse.category}:${desktopPulse.continuousMinutes}`
      const timeBucket = Math.floor(now / 15_000)
      const cachedInputs = expressionInputCache.get(sessionId)
      if (
        cachedInputs !== undefined
        && cachedInputs.persona === revisions.persona
        && cachedInputs.mood === revisions.mood
        && cachedInputs.life === revisions.life
        && cachedInputs.lens === lens
        && cachedInputs.sharedMemoryCount === sharedMemoryCount
        && cachedInputs.desktopPulseKey === desktopPulseKey
        && cachedInputs.timeBucket === timeBucket
        && (cachedInputs.recentPetMomentExpiresAt === undefined || now < cachedInputs.recentPetMomentExpiresAt)
      ) {
        lruSet(expressionInputCache, sessionId, cachedInputs, MAX_EXPRESSION_INPUT_CACHE_SESSIONS)
        return contextCache.getOrRenderExpression(
          sessionId,
          cachedInputs.fingerprint,
          now,
          cachedInputs.render,
        ).text
      }
      const {
        snapshot,
        customSchedule,
        body,
        ambient,
        relationship,
        recentPetMoment,
        subjectiveInsights,
        moodLevel,
        moodLabel,
      } = store.expressionSnapshotInputs(sessionId, now, sharedMemoryCount)
      const effectiveAmbient = isPersonalIsolated && ambient.duePromises.length > 0
        ? { ...ambient, duePromises: [] }
        : ambient
      const effectiveRelationship = isPersonalIsolated ? undefined : relationship
      const effectiveInsights = isPersonalIsolated ? [] : subjectiveInsights
      const bodyCue = summarizeBodyCue(body)
      const sharedOptional = pickDefined({
        relationship: effectiveRelationship, recentPetMoment, desktopPulse,
        subjectiveInsights: effectiveInsights.length > 0 ? effectiveInsights : undefined,
      })
      const fingerprint = buildExpressionSemanticFingerprint({
        personaRevision: revisions.persona,
        moodRevision: revisions.mood,
        lifeRevision: revisions.life,
        moodLevel,
        moodLabel,
        silent: snapshot.silent,
        playfulness: snapshot.persona.style.playfulness,
        proactivity: snapshot.proactivity,
        styleLength: snapshot.persona.style.length,
        cute: snapshot.persona.style.cute,
        action: snapshot.persona.style.action,
        customStyle: snapshot.persona.style.custom,
        swearLevel: snapshot.persona.style.swearLevel,
        swearWords: snapshot.persona.style.swearWords,
        filler: snapshot.persona.style.filler,
        selfMock: snapshot.persona.style.selfMock,
        ...pickDefined({
          userAddresses: snapshot.persona.style.userAddresses?.length ? snapshot.persona.style.userAddresses : undefined,
          bodyCueKey: bodyCue?.key,
        }),
        customSchedule,
        ambient: effectiveAmbient,
        ...sharedOptional,
        ambientBucketMinutes: contextCache.ambientBucketMinutes,
      })
      const render = () => renderExpressionContext(snapshot, {
        ambient: effectiveAmbient, body, customSchedule, compactStaticProse: true,
        ambientBucketMinutes: contextCache.ambientBucketMinutes, ...sharedOptional,
      })
      lruSet(expressionInputCache, sessionId, {
        persona: revisions.persona,
        mood: revisions.mood,
        life: revisions.life,
        lens,
        sharedMemoryCount,
        desktopPulseKey,
        timeBucket,
        recentPetMomentExpiresAt: recentPetMoment?.expiresAt,
        fingerprint,
        render,
      }, MAX_EXPRESSION_INPUT_CACHE_SESSIONS)
      return contextCache.getOrRenderExpression(
        sessionId,
        fingerprint,
        now,
        render,
      ).text
    },
  })
  ctx.systemPrompt.context({
    name: 'avenlo-companion:task', order: 240, required: true, interpolate: false,
    text: context => context.agent === undefined
      ? ''
      : generation.renderContext(context.agent, context.signal ?? lifetime.signal),
  })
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
    const nextJson = JSON.stringify(payload)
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
      handle.write(payload)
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
  ctx.effect(() => {
    const offPanic = ctx.on('avenlo/panic-silent', (silent) => { attentionArbiter.setPanicSilent(silent) }, { global: true })
    const offSilent = ctx.on('avenlo/silent-changed', (silent) => {
      if (!silent) attentionArbiter.setPanicSilent(false)
      else attentionArbiter.rescheduleWakeups()
    }, { global: true })
    const offSessionEvent = ctx.on('session/event', (_session, event) => {
      if (event.type === 'turn/start') {
        attentionArbiter.updateFocusSignal({ activeChatTurn: true, lastChatActivityAt: event.time })
      } else if (event.type === 'turn/end') {
        attentionArbiter.updateFocusSignal({ activeChatTurn: false, lastChatActivityAt: event.time })
      }
    }, { global: true })
    let lastDomainPersonaRev = store.contextRevisions().persona
    let lastDomainLifeRev = store.contextRevisions().life
    const offDomain = store.coreDb().subscribeDomainChanged((event) => {
      if (lifetime.signal.aborted) return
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
    const offMemoryChanged = ctx.on('avenlo/memory-changed', (detail) => {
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
      offSessionEvent()
      offDomain()
      offMemoryChanged()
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
    snapshotFor: (sessionId: string) => {
      const snap = store.snapshot(sessionId as SessionId)
      return sessionId.trim().length > 0 && readMemorySessionLens(ctx, sessionId) === 'incognito'
        ? { ...snap, growth: [] }
        : snap
    },
    silent: () => store.silent(),
    proactivity: () => store.proactivity(),
    ambientNow: (sessionId?: string, now?: number) => {
      const ambient = store.ambientNow(sessionId, now)
      return sessionId !== undefined && sessionId.trim().length > 0
        && readMemorySessionLens(ctx, sessionId) === 'incognito'
        && ambient.duePromises.length > 0
        ? { ...ambient, duePromises: [] }
        : ambient
    },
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
      const agents = ctx.get('agents')
      if (agents === undefined) return false
      const agent = agents.roots().find(root => root.session.id === sessionId)
      if (agent === undefined) return false
      const live = () => agents.get(agent.id) === agent
        && agents.roots().includes(agent)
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
    const agents = ctx.get('agents')
    if (
      agent.session.header.origin === 'subagent'
      || (agents !== undefined && !agents.roots().includes(agent))
    ) return result
    publish(false)
    return result
  }, { global: true })
  await ctx.inject(['agents', 'tools'], async (scope) => {
    const installed = new Map<Agent, ReturnType<Context['inject']>>()
    const isScopeLiveRoot = (agent: Agent | undefined): agent is Agent => isLiveRootAgent(scope, agent)
    const install = (agent: Agent): ReturnType<Context['inject']> | undefined => {
      if (!isScopeLiveRoot(agent)) return undefined
      const existing = installed.get(agent)
      if (existing !== undefined) return existing
      const fiber = agent.ctx.inject(['tools'], async (owner) => {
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
        await store.attachSession(agent.session.id)
        owner.fiber.assertActive()
        lifetime.signal.throwIfAborted()
        if (!isScopeLiveRoot(agent) || installed.get(agent) !== fiber) {
          return
        }
        owner.systemPrompt.context({
          name: PLUGIN_STATE_CURRENT_CONTEXT_NAME,
          order: PLUGIN_STATE_CURRENT_CONTEXT_ORDER,
          required: true,
          interpolate: false,
          text: (context) => {
            const rawText = readGlobalPluginStateText(ctx, context)
            const sessionLens = readMemorySessionLens(ctx, agent.session.id)
            if (rawText.length === 0 || !isPersonalHistoryIsolatedLens(sessionLens)) {
              return rawText
            }
            return redactIncognitoCompanionPluginStateText(rawText, (error) => {
              ctx.logger.debug('companion: isolated plugin-state redaction skipped: %s', error)
            }, sessionLens)
          },
        })
        const posture = ctx.pluginState.register('avenlo-companion-posture', {
          scope: { kind: 'session', id: agent.session.id }, maxBytes: store.maxSnapshotBytes,
        })
        postures.set(agent, posture)
        publish()
        registerCompanionTools(owner, agent, store, publish, lifetime.signal, generation, (kind) => {
          emitCompanionUpdated(ctx, kind)
        })
      })
      installed.set(agent, fiber)
      return fiber
    }
    scope.on('agent/created', async ({ agent }) => { await install(agent) })
    scope.on('agent/disposed', ({ agent }) => {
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
