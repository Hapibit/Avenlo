/** Host 拥有全局搭子投影，根会话只另登记自己的表达姿态。 */
import { dirname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-plugin-state'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import type { DomainHandle } from '@deepseek-ai/dsh-plugin-state'
import { CompanionStore } from './store.ts'
import type { CompanionExtendedPetAction, CompanionVibePreset } from './store.ts'
import { PET_INTERACTION_SPECS } from './body-action-transition.ts'
import { emitCompanionUpdated } from './events.ts'
import {
  bucketDesktopPulseMinutes,
  renderExpressionContext,
  renderTutoringAffectDynamicContext,
  renderTutoringAffectGuide,
} from './context.ts'
import type { ExpressionContextOptions } from './context.ts'
import {
  COMPANION_PERSONA_STATIC_SECTION_NAME,
  COMPANION_PERSONA_STATIC_SECTION_ORDER,
  CompanionContextCache,
  buildExpressionSemanticFingerprint,
  buildTutoringSemanticFingerprint,
  renderCompanionPersonaStaticSection,
  summarizeBodyCue,
} from './kv-cache-shield.ts'
import { registerCompanionTools } from './tools.ts'
import { CompanionUiRemote } from './remote.ts'
import { CompanionGenerationBridge } from './generation.ts'
import { CompanionLifeScheduler } from './life-scheduler.ts'
import { attachDesktopRhythmTracker, UserRhythmStore } from './user-rhythm-store.ts'
import {
  AttentionGate,
  type AmbientCalibrationSnapshot,
  type AmbientCandidate,
  type AmbientCandidateInput,
  type AmbientEmitOptions,
  type AmbientLiveContext,
  type AmbientPresentationMode,
  type AttentionEscalation,
  type AttentionEscalationChangedEvent,
  type AttentionEscalationInput,
  type AttentionGateOptions,
  type AttentionGateService,
  type BoundaryDecisionReason,
  type BoundaryDeliveryAction,
  type BoundaryDeliveryEvaluation,
  type EscalationSeverity,
  type ListEscalationsOptions,
  type ProactiveFeedbackOutcome,
  type ReplannableAmbientCandidate,
  type ReplannedAmbientQueueResult,
} from './attention-gate.ts'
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
  CompanionSnapshot,
  CompanionVoiceCommitmentInput,
} from './types.ts'
import { findIdleRootAgent, isLiveRootAgent, isRecord, lruSet, pickDefined, readServiceRecord } from './shared.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    avenloAttentionGate: AttentionGateService
    avenloCompanion: CompanionService & {
      recordPetInteraction(sessionId: SessionId | null, action: CompanionExtendedPetAction, signal: AbortSignal): Promise<boolean>
      setVibePreset(
        preset: CompanionVibePreset,
        signal?: AbortSignal,
        options?: { readonly preserveSilent?: boolean },
      ): Promise<void>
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

function readSanitizedDesktopPulse(ctx: Context): ExpressionContextOptions['desktopPulse'] {
  const service = readServiceRecord(ctx, 'avenloDesktopPulse')
  if (service === undefined || typeof service['current'] !== 'function') return undefined
  try {
    const snap: unknown = Reflect.apply(service['current'], service, [])
    if (!isRecord(snap)) return undefined
    if (snap['enabled'] !== true || snap['paused'] === true) return undefined
    const rawCategory = snap['category']
    if (typeof rawCategory !== 'string') return undefined
    const category = rawCategory.trim()
    if (category.length === 0 || category === 'blind' || !/^[a-z0-9_-]{1,32}$/iu.test(category)) return undefined
    const rawMinutes = snap['continuousMinutes']
    const rawMs = snap['continuousCategoryMs']
    const rawMinutesVal = typeof rawMinutes === 'number' && Number.isFinite(rawMinutes)
      ? Math.max(0, Math.floor(rawMinutes))
      : typeof rawMs === 'number' && Number.isFinite(rawMs)
        ? Math.max(0, Math.floor(rawMs / 60_000))
        : 0
    const continuousMinutes = bucketDesktopPulseMinutes(rawMinutesVal)
    // Strictly emit only { category, continuousMinutes }; raw window titles/process names never cross this seam.
    return { category, continuousMinutes }
  } catch (pulseError) {
    ctx.logger.debug('companion: desktop pulse read failed: %s', pulseError)
    return undefined
  }
}

const SHARED_MEMORY_COUNT_TTL_MS = 60_000

function createSharedMemoryCountReader(ctx: Context): {
  read(now?: number): number
  invalidate(): void
  dispose(): void
} {
  let cached: { count: number; fetchedAt: number; serviceRef: unknown } | undefined
  let subscribedService: unknown
  let unsubscribe: (() => void) | undefined

  const clearSubscription = (): void => {
    if (unsubscribe !== undefined) {
      try {
        unsubscribe()
      } catch (err) {
        ctx.logger.debug('companion: shared memory unsubscribe cleanup skipped: %s', err)
      }
      unsubscribe = undefined
    }
    subscribedService = undefined
  }

  const invalidate = (): void => {
    cached = undefined
  }

  return {
    read(now = Date.now()): number {
      const safeNow = Number.isFinite(now) ? now : Date.now()
      const service = readServiceRecord(ctx, 'avenloMemoryDigest')
      if (service === undefined || typeof service['getPetDigest'] !== 'function') {
        clearSubscription()
        cached = undefined
        return 0
      }
      if (service !== subscribedService) {
        clearSubscription()
        cached = undefined
        subscribedService = service
        if (typeof service['subscribe'] === 'function') {
          try {
            const unsub: unknown = Reflect.apply(service['subscribe'], service, [invalidate])
            if (typeof unsub === 'function') {
              unsubscribe = () => { Reflect.apply(unsub, undefined, []) }
            }
          } catch (subErr) {
            ctx.logger.debug('companion: shared memory digest subscribe skipped: %s', subErr)
          }
        }
      }
      if (
        cached !== undefined
        && cached.serviceRef === service
        && safeNow >= cached.fetchedAt
        && safeNow - cached.fetchedAt < SHARED_MEMORY_COUNT_TTL_MS
      ) {
        return cached.count
      }
      try {
        const items: unknown = Reflect.apply(service['getPetDigest'], service, [safeNow, { maxItems: 12 }])
        const count = Array.isArray(items) ? items.length : 0
        cached = { count, fetchedAt: safeNow, serviceRef: service }
        return count
      } catch (memoryErr) {
        ctx.logger.debug('companion: shared memory digest read degraded: %s', memoryErr)
        return cached?.serviceRef === service ? cached.count : 0
      }
    },
    invalidate,
    dispose(): void {
      clearSubscription()
      cached = undefined
    },
  }
}

function hasActiveVoiceCall(ctx: Context): boolean {
  const service = readServiceRecord(ctx, 'avenloVoicePresence')
  if (service === undefined || typeof service['hasActiveCall'] !== 'function') return false
  try {
    return Reflect.apply(service['hasActiveCall'], service, []) === true
  } catch (callError) {
    ctx.logger.debug('companion: voice presence probe failed: %s', callError)
    return false
  }
}

function quantizeStep001(value: number): number {
  const rounded = Math.round(value * 100) / 100
  return Object.is(rounded, -0) ? 0 : rounded
}

type CompanionPluginStatePayload = CompanionSnapshot | Omit<CompanionSnapshot, 'mood'>

function zeroCompanionContinuousFloats(payload: CompanionPluginStatePayload): unknown {
  const nextMood = 'mood' in payload
    ? { mood: { ...payload.mood, current: { energy: 0, warmth: 0, calm: 0 } } }
    : {}
  const nextVitals = payload.vitals === undefined
    ? {}
    : { vitals: { ...payload.vitals, current: { hunger: 0, thirst: 0, sleepiness: 0 } } }
  return { ...payload, ...nextMood, ...nextVitals }
}

/**
 * 将投射至 `pluginState` 的模拟心情与生理数值量化到 `0.01` 步长，并过滤已由 `<companion_expression>` 独立投影的
 * `subjective_insight` 避免双写，不改动原始 Store 精确快照。
 * @param snapshot - `CompanionStore.snapshot()` 返回的已结算全局快照。
 * @returns 字段顺序保持不变、连续浮点已按 `0.01` 分桶的新快照副本。
 */
export function quantizeCompanionSnapshotForPluginState(snapshot: CompanionSnapshot): CompanionSnapshot {
  const dedupedGrowth = snapshot.growth.filter(item => item.stream !== 'subjective_insight')
  const quantizedMood: CompanionSnapshot['mood'] = {
    ...snapshot.mood,
    current: {
      energy: quantizeStep001(snapshot.mood.current.energy),
      warmth: quantizeStep001(snapshot.mood.current.warmth),
      calm: quantizeStep001(snapshot.mood.current.calm),
    },
  }
  if (snapshot.vitals === undefined) {
    return { ...snapshot, growth: dedupedGrowth, mood: quantizedMood }
  }
  return {
    ...snapshot,
    growth: dedupedGrowth,
    mood: quantizedMood,
    vitals: {
      ...snapshot.vitals,
      current: {
        hunger: quantizeStep001(snapshot.vitals.current.hunger),
        thirst: quantizeStep001(snapshot.vitals.current.thirst),
        sleepiness: quantizeStep001(snapshot.vitals.current.sleepiness),
      },
    },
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
  CompanionLifeHeroSnapshot,
  CompanionTeachingStyle,
} from './types.ts'
export type { CompanionExtendedPetAction, CompanionVibePreset } from './store.ts'
export type { ExpressionContextOptions, ExpressionSnapshotInput } from './context.ts'
export type { LifeCommand, LifeOverview, BodyUpdate, BodyAction, BodyActionOutcome, BodyOverview, CompanionLifestyleView } from './types.ts'
/** Companion部署可配置的状态和成长上限。 */
export type Config = CompanionLimits
export { CompanionUiRemote } from './remote.ts'
export { AttentionGate, evaluateBoundaryDelivery, replanAmbientQueue } from './attention-gate.ts'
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
export type {
  AmbientCalibrationSnapshot,
  AmbientCandidate,
  AmbientCandidateInput,
  AmbientEmitOptions,
  AmbientLiveContext,
  AmbientPresentationMode,
  AttentionEscalation,
  AttentionEscalationChangedEvent,
  AttentionEscalationInput,
  AttentionGateOptions,
  AttentionGateService,
  BoundaryDecisionReason,
  BoundaryDeliveryAction,
  BoundaryDeliveryEvaluation,
  EscalationSeverity,
  ListEscalationsOptions,
  ProactiveFeedbackOutcome,
  ReplannableAmbientCandidate,
  ReplannedAmbientQueueResult,
}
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
  const personaPath = dshHomePath('avenlo', 'companion', 'persona.json')
  const store = await CompanionStore.open(personaPath, config)
  const rhythmStore = await UserRhythmStore.open(dirname(personaPath), {
    onError: (error: unknown) => {
      ctx.logger.debug('companion: user rhythm persistence warning: %s', error)
    },
  })
  const stopRhythmTracker = attachDesktopRhythmTracker(ctx, rhythmStore, () => store.silent(), lifetime.signal)
  ctx.effect(() => async () => {
    stopRhythmTracker()
    await rhythmStore.dispose()
    await store.flushLearningHighlights().catch((error: unknown) => {
      ctx.logger.warn('companion: failed to flush learning highlights on dispose: %s', error)
    })
    store.dispose()
  })
  const initialPersona = store.persona()
  if (initialPersona.name === 'Avenlo' && initialPersona.description === '') {
    await store.initializeLegacyDefaults(lifetime.signal)
    lifetime.signal.throwIfAborted()
  }
  const generation = new CompanionGenerationBridge(ctx, store, lifetime.signal, {
    readUserRhythm: targetDate => rhythmStore.summarizeForTarget(targetDate),
  })
  ctx.effect(() => () => { generation.dispose() })
  const publishTarget: { current?: () => void } = {}
  const scheduler = new CompanionLifeScheduler(ctx, store, generation, lifetime.signal, () => {
    publishTarget.current?.()
  })
  ctx.effect(() => async () => { await scheduler.dispose() })
  const contextCache = new CompanionContextCache()
  const MAX_EXPRESSION_INPUT_CACHE_SESSIONS = 128
  const expressionInputCache = new Map<SessionId, {
    readonly persona: number
    readonly mood: number
    readonly life: number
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
      const revisions = store.contextRevisions(sessionId)
      const sharedMemoryCount = sharedMemoryReader.read(now)
      const desktopPulse = readSanitizedDesktopPulse(ctx)
      const desktopPulseKey = desktopPulse === undefined ? '' : `${desktopPulse.category}:${desktopPulse.continuousMinutes}`
      const timeBucket = Math.floor(now / 15_000)
      const cachedInputs = expressionInputCache.get(sessionId)
      if (
        cachedInputs !== undefined
        && cachedInputs.persona === revisions.persona
        && cachedInputs.mood === revisions.mood
        && cachedInputs.life === revisions.life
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
      const bodyCue = summarizeBodyCue(body)
      const sharedOptional = pickDefined({
        relationship, recentPetMoment, desktopPulse,
        subjectiveInsights: subjectiveInsights.length > 0 ? subjectiveInsights : undefined,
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
        ...pickDefined({
          userAddresses: snapshot.persona.style.userAddresses?.length ? snapshot.persona.style.userAddresses : undefined,
          bodyCueKey: bodyCue?.key,
        }),
        customSchedule,
        ambient,
        ...sharedOptional,
        ambientBucketMinutes: contextCache.ambientBucketMinutes,
      })
      const render = () => renderExpressionContext(snapshot, {
        ambient, body, customSchedule, compactStaticProse: true,
        ambientBucketMinutes: contextCache.ambientBucketMinutes, ...sharedOptional,
      })
      lruSet(expressionInputCache, sessionId, {
        persona: revisions.persona,
        mood: revisions.mood,
        life: revisions.life,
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
    text: context => context.agent === undefined ? '' : generation.renderContext(context.agent, context.signal ?? lifetime.signal),
  })
  const handle = ctx.pluginState.register('avenlo-companion', { scope: { kind: 'global' }, rootsOnly: true, maxBytes: store.maxSnapshotBytes })
  const postures = new Map<Agent, DomainHandle>()
  const postureSerialized = new Map<Agent, string>()
  let lastPluginStateJson: string | undefined
  let lastPublishedPayload: CompanionPluginStatePayload | undefined
  let lastPublishedStructureJson: string | undefined
  let lastPassivePublishKey: string | undefined
  const remote: { current?: CompanionUiRemote } = {}
  const publish = (changed = true) => {
    lifetime.signal.throwIfAborted()
    if (!changed && lastPublishedPayload !== undefined) {
      const rev = store.contextRevisions()
      const nowBucket = Math.floor(Date.now() / 15_000)
      const passiveKey = `${rev.persona}:${rev.mood}:${rev.life}:${String(store.moodEnabled())}:${String(store.silent())}:${String(store.proactivity())}:${postures.size}:${nowBucket}`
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
    // 被动采样（agent/request 触发，changed=false）时，只要离散结构（心情标签、体感阈值提示、成长条目等）未变，
    // 绝不因浮点衰减漂移覆写 pluginState，彻底阻断 <runtime-context> 整包雪崩重放击穿 KV-Cache。
    const passiveFloatDriftOnly = !changed
      && lastPublishedPayload !== undefined
      && structureJson === lastPublishedStructureJson
    if (nextJson !== lastPluginStateJson && !passiveFloatDriftOnly) {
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
  const attentionGate = new AttentionGate({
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
  })
  ctx.effect(() => {
    const offPanic = ctx.on('avenlo/panic-silent', (silent) => {
      attentionGate.setPanicSilent(silent)
    }, { global: true })
    const offMemoryChanged = ctx.on('avenlo/memory-changed', (detail) => {
      sharedMemoryReader.invalidate()
      if (lifetime.signal.aborted) return
      void store.reconcileMemoryChange(detail, { signal: lifetime.signal }).then((outcome) => {
        if (lifetime.signal.aborted || outcome.changedIds.length === 0) return
        publish()
        emitCompanionUpdated(ctx, 'growth')
      }).catch((error: unknown) => {
        // Reconcile errors must never interrupt the objective memory change broadcast.
        ctx.logger.warn('companion: reconcileMemoryChange failed: %s', error)
      })
    }, { global: true })
    return () => {
      offPanic()
      offMemoryChanged()
    }
  })
  ctx.provide('avenloAttentionGate', attentionGate)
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
    async setVibePreset(preset, signal, options) {
      const combined = signal === undefined ? lifetime.signal : AbortSignal.any([lifetime.signal, signal])
      combined.throwIfAborted()
      const beforeSilent = store.silent()
      await store.setVibePreset(preset, combined, options)
      publish()
      const afterSilent = store.silent()
      if (afterSilent !== beforeSilent) {
        ctx.emit('avenlo/silent-changed', afterSilent)
      }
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
      const text = typeof input.text === 'string' ? input.text.trim().slice(0, 300) : ''
      const sid = typeof input.sessionId === 'string' && input.sessionId.trim().length > 0 ? input.sessionId.trim() : 'voice'
      if (combined.aborted || store.silent() || text.length === 0) return false
      try {
        await store.applyLife({ kind: 'promise', text }, { human: false, sessionId: sid }, combined)
        publish(); emitCompanionUpdated(ctx, 'life'); return true
      } catch (error: unknown) {
        if (error instanceof TypeError || error instanceof ReferenceError || error instanceof SyntaxError) throw error
        ctx.logger.warn('companion: recordVoiceCommitment failed: %s', error)
        return false
      }
    },
    personaTree: () => store.personaTree(),
    queryPersonaTree: (query: string, maxNodes?: number) => store.queryPersonaTree(query, maxNodes),
    contextCacheTelemetry: () => contextCache.telemetry(),
  })
  publish(false)
  remote.current = new CompanionUiRemote(
    ctx,
    store,
    lifetime.signal,
    publish,
    generation,
    scheduler,
    now => sharedMemoryReader.read(now),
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
