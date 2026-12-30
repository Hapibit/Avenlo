/**
 * Two-tier proactive companion engine for the desktop pet (`avenlo-pet`):
 * - Tier A (`0` Token): Late-night grind sleep nudge & `> 3h` neglect poke.
 * - Tier B (`maxTokens <= 512`, `[SKIP]` allowed, zero unsolicited TTS): Daily first-open,
 *   next-day digest continuation, late-night stay-up scolding, AFK welcome back,
 *   focus-to-video teasing, IDE-terminal stuck care, schedule transitions, and daytime check-ins.
 * Strictly honors 4 `PetVibePreset` tiers, micro-pause hold-off (`3s <= idleMs <= 45s`),
 * +/-25% natural jitter, 90s hot-chat protection, privacy shields, and `<10ms` `panic-silent` halt.
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { detectPulseBoundaryTransition, drainOwnedAmbientCandidates } from './ambient-replan-dispatcher.ts'
import type { PetBubbleAction } from './desktop.ts'
import {
  checkPetBackgroundLlmPermit, debugPetOptionalError, readCompanionPersonaContext, readPetSessionMemoryLens,
  recordPetBackgroundLlmUsage, releasePetBackgroundLlmPermit, resolveModelSelection, runPetLlmFallbackStream,
  type PetSessionMemoryLens,
} from './ephemeral-chat.ts'
import type { AmbientAttentionGate, ProactiveFeedbackOutcome, ProactiveNoticeBudget } from './inner-state-notices.ts'
import type { PetProactiveDeliveryInput, PetProactiveDeliveryOutcome } from './proactive-delivery-bridge.ts'
import {
  computeProactiveWakeupAt, emptyCalibration, enqueueProactiveDeferredCandidate,
  estimateProactiveTokens as estimateTokens, EventDrivenWakeupController, FEEDBACK_OUTCOME_RULES,
  hydrateLocalFeedbackMaps, inferProactiveKindFromNoticeId, pickProactiveMemeImage, raceWithAbort,
  roundFeedbackMultiplier, runProactiveAmbientReplan, type StoredLocalCalibration,
} from './proactive-replan-bridge.ts'
import { addBoundedSet, localDayKey, lruSet, pickDefined } from './shared.ts'
import {
  buildUnifiedProspectiveIntents, formatProspectiveIntentNote, isNearDuplicateIntent, type ProspectiveIntentItem,
} from './prospective-intents.ts'
import {
  buildProactiveQuickChatDraft, buildTierBPrompt, getAmbientCheckinFallbackLines,
  isDigestHookCooling, pickDigestHook, quickChatPair, resolveProactiveActionHint,
  type CompanionVoiceTier, type PickedDigestHook, type ProactiveDigestItem,
  type ProactiveLearningHighlight, type ProactiveMoment,
} from './proactive-prompts.ts'
import {
  applyNaturalJitter, buildRelationshipCadenceSignal, isInHotChatWindow, LATE_NIGHT_GRIND_MS, MINUTE_MS,
  NEGLECTED_THRESHOLD_MS, scaleVibePolicyByRelationship, shouldHoldOffForActiveTyping, VIBE_POLICIES,
  type RelationshipCadenceSignal, type VibePolicy,
} from './proactive-timing.ts'
import { readCompanionService } from './service-contracts.ts'
import { proactiveChatSettings, pruneSurfacedDigestIds } from './state.ts'
import { extractPetChatReplyText } from './store.ts'
import type { PetNoticeActionHint, PetProfile, PetVibePreset } from './types.ts'

const DEFAULT_NOTICE_TTL_MS = 14_000, TIER_B_MAX_TOKENS = 512, TIER_B_RETRY_TOKENS = 1536, TIER_B_TIMEOUT_MS = 45_000

/** Minimal duck-typed L0 desktop pulse snapshot read from `avenloDesktopPulse`. */
export interface ProactivePulseView {
  readonly enabled: boolean
  readonly category: string
  readonly paused: boolean
  readonly pauseReason?: string
  readonly processTag?: string
  readonly idleMs: number
  readonly continuousCategoryMs: number
  readonly switchCount5m: number
  readonly ideTerminalPingPong5m: number
  readonly sampledAt: number
}

/** Optional duck-typed `avenloMemoryDigest` snapshot consumed by Tier A & Tier B openers. */
export interface PetMemoryDigestView {
  readonly summary?: string
  readonly recentTopics?: readonly string[]
  readonly openThreads?: readonly string[]
  readonly promises?: readonly string[]
  readonly moodHint?: string
  readonly items?: readonly ProactiveDigestItem[]
}

/** Daily Tier B LLM usage ledger reported to settings UI. */
export interface ProactiveDailyUsage {
  readonly dailyTurnsUsed: number
  readonly dailyTokensUsed: number
  readonly dailyMaxTurns: number
  readonly dailyMaxTokens: number
}

/** Per-category self-calibrated proactive cooldown snapshot (Pro-Memory feedback loop). */
export interface ProactiveCalibrationSnapshot {
  readonly kind: string
  readonly cooldownMultiplier: number
  readonly consecutiveNegative: number
  readonly positiveStreak: number
  readonly replied: number
  readonly dismissed: number
  readonly ignored: number
  readonly silencedAfter: number
  readonly lastFeedbackAt?: number
}

/** Serializable Pro-Memory calibration + one-shot retired intent state persisted across restarts. */
export interface ProactiveFeedbackState {
  readonly version: 1
  readonly calibration: readonly ProactiveCalibrationSnapshot[]
  readonly retiredIntentIds: readonly string[]
}

interface ActiveProactiveNoticeRecord {
  readonly noticeId: string
  readonly kind: string
  readonly emittedAt: number
  readonly expiresAt: number
  readonly intentId?: string
  resolved: boolean
  tentativeIgnored: boolean
  ignoredRollback?: {
    readonly cooldownMultiplier: number
    readonly consecutiveNegative: number
    readonly positiveStreak: number
  }
}

const FEEDBACK_REPLY_WINDOW_MS = 5 * MINUTE_MS
const FEEDBACK_SILENCE_WINDOW_MS = 10 * MINUTE_MS
const FEEDBACK_IGNORE_GRACE_MS = 30_000

/** Options configuring {@link ProactiveEngine}. */
export interface ProactiveEngineOptions {
  /** Optional Cordis context for fallback `llm` resolution. */
  readonly ctx?: Context
  /** Clock provider returning epoch milliseconds (defaults to `Date.now`). */
  readonly now?: () => number
  /** Deterministic PRNG returning `[0, 1)` for natural cadence jitter (defaults to `Math.random`). */
  readonly rng?: () => number
  /** Periodic background check interval in milliseconds (`<= 0` disables timer; default `60_000`). */
  readonly pollIntervalMs?: number
  /** Bubble display duration in milliseconds (default `14_000`). */
  readonly noticeTtlMs?: number
  /** Optional shared notice budget coordinated with `FlowBreakTracker` / `InnerStateNoticeScheduler`. */
  readonly budget?: ProactiveNoticeBudget
  /** Optional host `avenloAttentionGate` (or lazy resolver) for unified ambient budget delegation. */
  readonly attentionGate?: AmbientAttentionGate | (() => AmbientAttentionGate | undefined)
  /** Optional reader returning the current 4-tier local companion voice style (defaults to `'playful'`). */
  readonly voiceTier?: () => CompanionVoiceTier
  /** Reader returning the active pet's `PetProfile` (for `proactiveChat` settings). */
  readonly readProfile: () => PetProfile | undefined
  /** Predicate returning true when every active root Session is currently idle. */
  readonly allRootsIdle: () => boolean
  /** Resolver returning the preferred live root `Agent` (bound or primary open root). */
  readonly resolveRootAgent: () => Agent | undefined
  /** Predicate reading companion silence state (`true` suppresses all proactive output). */
  readonly isSilent: () => boolean
  /** Optional predicate reading emergency panic-silent state. */
  readonly isPanicSilent?: () => boolean
  /** Optional predicate returning true when an active voice call is running. */
  readonly hasActiveCall?: () => boolean
  /** Optional reader returning the latest L0 `DesktopPulseSnapshot`. */
  readonly readDesktopPulse?: () => ProactivePulseView | undefined
  /** Optional reader returning unified persona, growth, relationship & recentPetMoment context. */
  readonly readPersonaContext?: (sessionId?: string, nowMs?: number, lens?: PetSessionMemoryLens) => string | undefined
  /** Optional reader returning simulated companion mood/anger/sleeping snapshot. */
  readonly readCompanionSnapshot?: () => {
    readonly anger?: number
    readonly moodLabel?: string
    readonly userSleeping?: boolean
  } | undefined
  /** Optional reader returning bounded `avenloMemoryDigest` topics/promises. */
  readonly readMemoryDigest?: (sessionId?: string) => PetMemoryDigestView | undefined
  /** Optional reader returning the current companion proactivity slider `[0..100]`. */
  readonly readProactivity?: () => number | undefined
  /** Optional reader returning current companion schedule activity, resting state, and upcoming promises. */
  readonly readAmbientNow?: () => {
    readonly activity?: string
    readonly summary?: string
    readonly resting?: string
    readonly duePromises?: readonly (
      | string
      | { readonly id?: string; readonly text: string; readonly targetDate?: string; readonly dueAt?: number }
    )[]
  } | undefined
  /** Optional reader returning upcoming owner todos (`<= 2` items). */
  readonly readUpcomingTodos?: () => readonly { readonly id?: string; readonly text: string; readonly dueAt: number | null }[]
  /** Optional reader returning recent cross-session learning highlights (`confused` / `aha` / `explored`). */
  readonly readLearningHighlights?: (sessionId?: string, nowMs?: number) => readonly ProactiveLearningHighlight[]
  /** Optional privacy lens resolver (`'incognito'` suppresses personal memory/digest proactive leakage). */
  readonly readSessionLens?: (sessionId: string) => PetSessionMemoryLens
  /** Silent bubble publisher (strictly zero unsolicited TTS). */
  readonly pushNotice: (
    sessionId: SessionId | null, text: string, ttlMs: number,
    options?: {
      noticeId?: string
      actions?: readonly PetBubbleAction[]
      priority?: 'normal' | 'interactive'
      actionHint?: PetNoticeActionHint
      imageName?: string
    },
  ) => boolean
  /** Optional cross-device delivery bridge routing proactive notices through `avenloAttentionArbiter`. */
  readonly deliverNotice?: (input: PetProactiveDeliveryInput) => Promise<PetProactiveDeliveryOutcome>
  /** Immediate bubble clearer invoked on `panic-silent` or silence toggle. */
  readonly clearNotices: () => void
  /** Optional callback triggering a gentle local pet animation clip alongside a Tier B opener. */
  readonly onSyncPetAction?: () => void
  /** Optional reader returning persisted `digest.id -> surfacedAtMs` cooldown records. */
  readonly readSurfacedDigestIds?: () => Readonly<Record<string, number>> | undefined
  /** Optional writer persisting a newly surfaced `digest.id` timestamp. */
  readonly markDigestSurfaced?: (id: string, atMs: number) => void
  /** Optional persisted Pro-Memory feedback calibration & retired intent snapshot restored on startup. */
  readonly initialFeedbackState?: ProactiveFeedbackState
  /** Optional callback notified whenever feedback calibration or retired intents mutate. */
  readonly onFeedbackStateChanged?: (state: ProactiveFeedbackState) => void
}

/**
 * Coordinates Tier A (`0`-Token contextual bubbles) and Tier B (bounded light openers)
 * while respecting `PetVibePreset`, micro-pause hold-off, privacy shields, and `<10ms` emergency silence.
 */
export class ProactiveEngine {
  private readonly ctx: Context | undefined
  private readonly now: () => number
  private readonly rng: () => number
  private readonly noticeTtlMs: number
  private readonly budget: ProactiveNoticeBudget | undefined
  private readonly attentionGate: AmbientAttentionGate | (() => AmbientAttentionGate | undefined) | undefined
  private readonly voiceTier: () => CompanionVoiceTier
  private readonly readProfile: () => PetProfile | undefined
  private readonly allRootsIdle: () => boolean
  private readonly resolveRootAgent: () => Agent | undefined
  private readonly isSilent: () => boolean
  private readonly isPanicSilent: () => boolean
  private readonly hasActiveCall: () => boolean
  private readonly readDesktopPulse: () => ProactivePulseView | undefined
  private readonly readPersonaContext: (sessionId?: string, nowMs?: number, lens?: PetSessionMemoryLens) => string | undefined
  private readonly readCompanionSnapshot: NonNullable<ProactiveEngineOptions['readCompanionSnapshot']>
  private readonly readMemoryDigest: NonNullable<ProactiveEngineOptions['readMemoryDigest']>
  private readonly readProactivityOption: (() => number | undefined) | undefined
  private readonly readAmbientNow: NonNullable<ProactiveEngineOptions['readAmbientNow']>
  private readonly readUpcomingTodos: NonNullable<ProactiveEngineOptions['readUpcomingTodos']>
  private readonly readLearningHighlights: NonNullable<ProactiveEngineOptions['readLearningHighlights']>
  private readonly readSessionLens: (sessionId: string) => PetSessionMemoryLens
  private readonly pushNotice: ProactiveEngineOptions['pushNotice']
  private readonly deliverNotice: ProactiveEngineOptions['deliverNotice']
  private readonly clearNotices: () => void
  private readonly onSyncPetAction: (() => void) | undefined
  private readonly readSurfacedDigestIdsOption: (() => Readonly<Record<string, number>> | undefined) | undefined
  private readonly markDigestSurfacedOption: ((id: string, atMs: number) => void) | undefined
  private readonly onFeedbackStateChangedOption: ((state: ProactiveFeedbackState) => void) | undefined

  private readonly kindLastAt = new Map<string, number>()
  private readonly surfacedDigestIds = new Map<string, number>()
  private readonly localCalibrationByKind = new Map<string, StoredLocalCalibration>()
  private readonly retiredIntentIds = new Set<string>()
  private readonly resolvedNoticeIds = new Set<string>()
  private activeNotice: ActiveProactiveNoticeRecord | undefined
  private currentDayKey: string | undefined
  private lastKnownDayKey: string | undefined
  private tierACountToday = 0
  private tierBTurnsToday = 0
  private tierBTokensToday = 0
  private emittedNoticesToday = 0
  private lastAnyEmitAt = Number.NEGATIVE_INFINITY
  private lastUserInteractionAt: number
  private lastCheckinAt: number
  private nextAmbientCheckinGapMs: number | undefined
  private lastAmbientPreset: PetVibePreset | undefined
  private lastAmbientBaseIdleMs: number | undefined
  private recentDismissStreak = 0
  private recentPositiveCount = 0
  private greetedFirstOpenDay: string | undefined
  private digestSurfacedDay: string | undefined
  private lastPulseCategory: string | undefined
  private lastPulseContinuousMs = 0
  private lastPulseSnapshot: ProactivePulseView | undefined
  private readonly recentlyReplannedKeys = new Map<string, number>()
  private hadAfkGap = false
  private afkReturnedAt: number | undefined
  private lastAmbientActivity: string | undefined
  private readonly recentTierBLines: string[] = []

  private panicSilent = false
  private disposed = false
  private inFlightTierB: AbortController | undefined
  private readonly pendingDeliveryRef: { current: Promise<void> | undefined } = { current: undefined }
  private readonly wakeup: EventDrivenWakeupController

  /**
   * Create a new proactive companion engine.
   * @param options - Context readers, policies, and bubble callbacks.
   */
  constructor(options: ProactiveEngineOptions) {
    this.ctx = options.ctx; this.now = options.now ?? Date.now; this.rng = options.rng ?? Math.random
    this.noticeTtlMs = options.noticeTtlMs ?? DEFAULT_NOTICE_TTL_MS
    this.budget = options.budget; this.attentionGate = options.attentionGate
    this.voiceTier = options.voiceTier ?? (() => 'playful'); this.readProfile = options.readProfile
    this.allRootsIdle = options.allRootsIdle; this.resolveRootAgent = options.resolveRootAgent
    this.isSilent = options.isSilent; this.isPanicSilent = options.isPanicSilent ?? (() => false)
    this.hasActiveCall = options.hasActiveCall ?? (() => false)
    this.readDesktopPulse = options.readDesktopPulse ?? (() => undefined)
    const ctx = options.ctx
    this.readSessionLens = options.readSessionLens ?? (ctx !== undefined ? sid => readPetSessionMemoryLens(ctx, sid) : () => 'full')
    this.readPersonaContext = options.readPersonaContext ?? (ctx !== undefined
      ? (sid, nowMs, lens) => readCompanionPersonaContext(ctx, sid, nowMs, lens ?? this.resolveSessionLens(sid))
      : () => undefined)
    this.readCompanionSnapshot = options.readCompanionSnapshot ?? (() => undefined)
    this.readMemoryDigest = options.readMemoryDigest ?? (() => undefined)
    this.readProactivityOption = options.readProactivity
    this.readAmbientNow = options.readAmbientNow ?? (() => undefined)
    this.readUpcomingTodos = options.readUpcomingTodos ?? (() => [])
    this.readLearningHighlights = options.readLearningHighlights ?? (() => [])
    this.pushNotice = options.pushNotice; this.deliverNotice = options.deliverNotice
    this.clearNotices = options.clearNotices; this.onSyncPetAction = options.onSyncPetAction
    this.readSurfacedDigestIdsOption = options.readSurfacedDigestIds
    this.markDigestSurfacedOption = options.markDigestSurfaced
    this.onFeedbackStateChangedOption = options.onFeedbackStateChanged

    const startNow = this.now()
    this.lastUserInteractionAt = startNow
    this.lastCheckinAt = startNow
    this.currentDayKey = localDayKey(startNow)
    this.lastKnownDayKey = this.currentDayKey

    const wakeupIntervalMs = options.pollIntervalMs ?? MINUTE_MS
    this.wakeup = new EventDrivenWakeupController(
      `pet-proactive-${randomUUID().slice(0, 8)}`, wakeupIntervalMs, this.now, () => this.resolveAttentionGate(),
      (nowMs) => {
        const settings = this.effectiveSettings()
        const pendingExpiry = this.activeNotice !== undefined && !this.activeNotice.resolved && !this.activeNotice.tentativeIgnored
          ? this.activeNotice.expiresAt + FEEDBACK_IGNORE_GRACE_MS : undefined
        return computeProactiveWakeupAt({
          nowMs, intervalMs: wakeupIntervalMs, enabled: settings.enabled,
          inactive: this.disposed || this.panicSilent || this.isPanicSilent() || this.isSilent() || settings.vibePreset === 'focus-silent',
          temporarilySuspended: this.hasActiveCall(),
          lastUserInteractionAt: this.lastUserInteractionAt, lastCheckinAt: this.lastCheckinAt,
          neglectedThresholdMs: NEGLECTED_THRESHOLD_MS,
          checkinGapMs: settings.enabled ? this.ensureAmbientJitterGap(settings.vibePreset, settings.policy) : 0,
          immediateCheckPending: settings.enabled && this.greetedFirstOpenDay !== localDayKey(nowMs),
          ...pickDefined({ pendingNoticeExpiryAt: pendingExpiry }),
        })
      },
      () => this.evaluateTick().then(() => undefined, (error: unknown) => {
        console.warn('pet: proactive wakeup tick failed:', error instanceof Error ? error.message : String(error))
      }),
    )
    if (options.initialFeedbackState !== undefined) {
      this.hydrateFeedbackState(options.initialFeedbackState)
    } else {
      this.wakeup.sync()
    }
  }

  private isFocusBlocked(nowMs: number): boolean {
    const level = this.resolveAttentionGate()?.getFocusLevel?.(nowMs)
    return level === 'L0_CODING_FLOW' || level === 'DND_OR_CALL'
  }

  /** 注册或刷新事件驱动合并唤醒任务（优先托管给 `AttentionArbiter`）。 */
  attachWakeupSchedule(): void { this.wakeup.sync() }
  /** 解除旧仲裁器唤醒注册，便于热重载时重新绑定。 */
  detachWakeupSchedule(armStandaloneFallback = true): void { this.wakeup.detachWakeupSchedule(armStandaloneFallback) }

  private refreshDay(nowMs: number): { readonly crossedDay: boolean; readonly dayKey: string } {
    const key = localDayKey(nowMs)
    const crossedDay = this.lastKnownDayKey !== undefined && this.lastKnownDayKey !== key
    if (this.currentDayKey !== key) {
      this.currentDayKey = key
      this.tierACountToday = 0
      this.tierBTurnsToday = 0
      this.tierBTokensToday = 0
      this.emittedNoticesToday = 0
    }
    this.lastKnownDayKey = key
    return { crossedDay, dayKey: key }
  }

  private resolvedPetName(): string {
    return this.readProfile()?.name.trim() || '大肥鱼'
  }

  private resolveRelationshipCadenceSignal(nowMs: number): RelationshipCadenceSignal | undefined {
    let summary: unknown
    if (this.ctx !== undefined && this.resolveSessionLens(this.resolveRootAgent()?.session.id) !== 'incognito') {
      const companion = readCompanionService(this.ctx)
      if (typeof companion?.relationshipSummary === 'function') {
        try { summary = companion.relationshipSummary(nowMs) }
        catch (error: unknown) { debugPetOptionalError(this.ctx, 'proactive-relationship-cadence', error) }
      }
    }
    return buildRelationshipCadenceSignal({
      summary, recentDismissStreak: this.recentDismissStreak, recentPositiveCount: this.recentPositiveCount,
    })
  }

  private effectiveSettings(): {
    readonly enabled: boolean
    readonly vibePreset: PetVibePreset
    readonly dailyMaxTurns: number
    readonly dailyMaxTokens: number
    readonly policy: VibePolicy
  } {
    const profile = this.readProfile()
    const resolved = profile === undefined
      ? { enabled: false, vibePreset: 'normal-buddy' as const, dailyMaxTurns: 0, dailyMaxTokens: 0 }
      : proactiveChatSettings(profile)
    const basePolicy = VIBE_POLICIES[resolved.vibePreset]
    const policy = resolved.vibePreset === 'focus-silent'
      ? basePolicy
      : scaleVibePolicyByRelationship(basePolicy, this.resolveRelationshipCadenceSignal(this.now()))
    return { ...resolved, policy }
  }

  private ensureAmbientJitterGap(preset: PetVibePreset, policy: VibePolicy): number {
    const idleChanged = this.lastAmbientBaseIdleMs !== policy.ambientCheckinIdleMs
    if (this.nextAmbientCheckinGapMs === undefined || this.lastAmbientPreset !== preset || idleChanged) {
      this.lastAmbientPreset = preset; this.lastAmbientBaseIdleMs = policy.ambientCheckinIdleMs
      this.nextAmbientCheckinGapMs = applyNaturalJitter(policy.ambientCheckinIdleMs, this.rng)
    }
    return this.nextAmbientCheckinGapMs
  }

  private refreshAmbientJitterGap(preset: PetVibePreset, policy: VibePolicy): void {
    this.lastAmbientPreset = preset
    this.lastAmbientBaseIdleMs = policy.ambientCheckinIdleMs
    this.nextAmbientCheckinGapMs = applyNaturalJitter(policy.ambientCheckinIdleMs, this.rng)
  }

  /**
   * Read the current local-day Tier B turn/token ledger and configured ceilings (`0` means uncapped).
   * @returns Current daily proactive chat usage summary.
   */
  getDailyUsage(): ProactiveDailyUsage {
    this.refreshDay(this.now())
    const settings = this.effectiveSettings()
    const maxTurns = settings.vibePreset === 'focus-silent' ? 0 : settings.dailyMaxTurns
    const maxTokens = settings.vibePreset === 'focus-silent' ? 0 : settings.dailyMaxTokens
    return {
      dailyTurnsUsed: this.tierBTurnsToday,
      dailyTokensUsed: this.tierBTokensToday,
      dailyMaxTurns: maxTurns,
      dailyMaxTokens: maxTokens,
    }
  }

  /**
   * Record direct user interaction with the pet or conversation so neglect timers reset cleanly,
   * and automatically credit `'replied'` feedback when responding promptly to a recent proactive bubble.
   */
  recordUserActivity(): void {
    const now = this.now()
    const pending = this.activeNotice
    if (
      pending !== undefined
      && (!pending.resolved || pending.tentativeIgnored)
      && now - pending.emittedAt <= FEEDBACK_REPLY_WINDOW_MS
    ) {
      this.recordNoticeFeedback('replied', { noticeId: pending.noticeId, kind: pending.kind, nowMs: now })
    }
    this.lastUserInteractionAt = now
    this.lastCheckinAt = now
    this.nextAmbientCheckinGapMs = undefined
    this.hadAfkGap = false
    this.afkReturnedAt = undefined
    this.wakeup.sync()
  }

  private resolveSessionLens(sessionId: string | null | undefined): PetSessionMemoryLens {
    if (typeof sessionId !== 'string' || sessionId.trim().length === 0) return 'full'
    try {
      const raw: unknown = this.readSessionLens(sessionId)
      return raw === 'full' || raw === 'workspace' || raw === 'incognito' ? raw : 'incognito'
    } catch (error: unknown) {
      debugPetOptionalError(this.ctx, 'proactive-session-lens', error)
      return 'incognito'
    }
  }

  /**
   * Build the unified, deduplicated Pro-Memory prospective intent view uniting
   * `companion` promises, `pet` todos, and `memory` promises (filtering out one-shot retired intents).
   */
  getUnifiedProspectiveIntents(sessionId?: string, nowMs = this.now()): readonly ProspectiveIntentItem[] {
    if (this.resolveSessionLens(sessionId) !== 'full') return []
    const ambient = this.readAmbientNow()
    const digest = this.readMemoryDigest(sessionId)
    const surfaced = this.surfacedDigestMap(nowMs)
    const memoryPromises: { id?: string; text: string }[] = []
    if (digest?.items !== undefined && digest.items.length > 0) {
      for (const item of digest.items) {
        if (item.kind === 'promise' && !isDigestHookCooling(item.id, item.text, surfaced, nowMs)) {
          memoryPromises.push({ id: item.id, text: item.text })
        }
      }
    } else if (digest?.promises !== undefined) {
      for (const text of digest.promises) {
        if (!isDigestHookCooling(undefined, text, surfaced, nowMs)) memoryPromises.push({ text })
      }
    }
    return buildUnifiedProspectiveIntents({
      ...pickDefined({ companionPromises: ambient?.duePromises }),
      petTodos: this.readUpcomingTodos(), memoryPromises, retiredIntentIds: this.retiredIntentIds, nowMs, maxItems: 5,
    })
  }

  /**
   * Mark a surfaced prospective intent as one-shot retired so it will not be repeated proactively.
   * @param intentId - Unified prospective intent identifier.
   */
  retireProspectiveIntent(intentId: string): void {
    const clean = intentId.trim()
    if (!clean) return
    const alreadyRetired = this.retiredIntentIds.has(clean)
    addBoundedSet(this.retiredIntentIds, clean, 64)
    if (!alreadyRetired) this.emitFeedbackStateChanged()
  }

  /**
   * Export a bounded, serializable snapshot of Pro-Memory calibration and retired intents.
   * @returns Serializable feedback state version 1 snapshot.
   */
  exportFeedbackState(): ProactiveFeedbackState {
    const calibration = [...this.localCalibrationByKind.keys()].map(kind => this.getCalibrationSnapshot(kind))
    return { version: 1, calibration, retiredIntentIds: [...this.retiredIntentIds] }
  }

  /** Restore persisted Pro-Memory feedback calibration and retired intents across restarts. */
  private hydrateFeedbackState(state: ProactiveFeedbackState): void {
    hydrateLocalFeedbackMaps(state, this.localCalibrationByKind, this.retiredIntentIds)
    this.syncCalibrationToAttentionGate()
  }

  /** Push locally hydrated calibration state into an attached `AttentionGate`. */
  syncCalibrationToAttentionGate(): void {
    const gate = this.resolveAttentionGate()
    this.wakeup.sync()
    if (gate?.hydrateAmbientCalibration === undefined || this.localCalibrationByKind.size === 0) return
    gate.hydrateAmbientCalibration(
      [...this.localCalibrationByKind.keys()].map((kind) => {
        const { kind: category, ...rest } = this.getCalibrationSnapshot(kind)
        return { category, ...rest }
      }),
    )
  }

  private emitFeedbackStateChanged(): void {
    if (this.onFeedbackStateChangedOption === undefined) return
    try { this.onFeedbackStateChangedOption(this.exportFeedbackState()) }
    catch (error: unknown) { debugPetOptionalError(this.ctx, 'proactive-feedback-callback', error) }
  }

  private markNoticeResolved(noticeId: string | undefined): void {
    const clean = noticeId?.trim()
    if (clean) addBoundedSet(this.resolvedNoticeIds, clean, 64)
  }

  /**
   * Record user response feedback (`replied` / `dismissed` / `ignored` / `silenced_after`)
   * for a proactive bubble to dynamically self-calibrate future cooldowns (Pro-Memory).
   * @param outcome - Observed user feedback outcome.
   * @param options - Optional notice ID, category kind, and timestamp.
   * @returns Updated calibration snapshot for the affected proactive category.
   */
  recordNoticeFeedback(
    outcome: ProactiveFeedbackOutcome,
    options?: { readonly noticeId?: string; readonly kind?: string; readonly nowMs?: number },
  ): ProactiveCalibrationSnapshot {
    const nowMs = options?.nowMs ?? this.now()
    const cleanNoticeId = options?.noticeId?.trim() || undefined
    const matchedActive = this.activeNotice !== undefined
      && (!this.activeNotice.resolved || (this.activeNotice.tentativeIgnored && outcome !== 'ignored'))
      && (cleanNoticeId === undefined || cleanNoticeId === this.activeNotice.noticeId)
      ? this.activeNotice
      : undefined
    const kind = (
      options?.kind?.trim()
      || matchedActive?.kind
      || (cleanNoticeId !== undefined && this.activeNotice?.noticeId === cleanNoticeId ? this.activeNotice.kind : undefined)
      || inferProactiveKindFromNoticeId(cleanNoticeId)
      || 'ambient-checkin'
    )
    if (
      cleanNoticeId !== undefined
      && matchedActive === undefined
      && (
        this.resolvedNoticeIds.has(cleanNoticeId)
        || (this.activeNotice?.noticeId === cleanNoticeId && this.activeNotice.resolved && !this.activeNotice.tentativeIgnored)
      )
    ) {
      return this.getCalibrationSnapshot(kind)
    }
    const supersedingTarget = matchedActive !== undefined && matchedActive.tentativeIgnored && outcome !== 'ignored'
      ? matchedActive
      : undefined

    let entry = this.localCalibrationByKind.get(kind)
    if (entry === undefined) {
      entry = emptyCalibration()
      lruSet(this.localCalibrationByKind, kind, entry, 64)
    }

    const retireIfReplied = (target: ActiveProactiveNoticeRecord) => {
      if (outcome === 'replied' && target.intentId !== undefined) addBoundedSet(this.retiredIntentIds, target.intentId, 64)
    }
    if (supersedingTarget !== undefined) {
      if (entry.ignored > 0 && supersedingTarget.ignoredRollback !== undefined) {
        entry.ignored -= 1
        entry.cooldownMultiplier = supersedingTarget.ignoredRollback.cooldownMultiplier
        entry.consecutiveNegative = supersedingTarget.ignoredRollback.consecutiveNegative
        entry.positiveStreak = supersedingTarget.ignoredRollback.positiveStreak
      }
      supersedingTarget.tentativeIgnored = false; delete supersedingTarget.ignoredRollback; supersedingTarget.resolved = true
      retireIfReplied(supersedingTarget); this.markNoticeResolved(supersedingTarget.noticeId)
    } else if (matchedActive !== undefined) {
      if (outcome === 'ignored') {
        matchedActive.ignoredRollback = {
          cooldownMultiplier: entry.cooldownMultiplier,
          consecutiveNegative: entry.consecutiveNegative,
          positiveStreak: entry.positiveStreak,
        }
        matchedActive.tentativeIgnored = true
      } else {
        matchedActive.resolved = true; matchedActive.tentativeIgnored = false
        this.markNoticeResolved(matchedActive.noticeId); retireIfReplied(matchedActive)
      }
    } else if (outcome !== 'ignored') {
      this.markNoticeResolved(cleanNoticeId)
    }
    const rule = FEEDBACK_OUTCOME_RULES[outcome]
    entry[rule.counter] += 1
    if (rule.resetNeg) {
      entry.positiveStreak += 1; entry.consecutiveNegative = 0
      this.recentPositiveCount += 1; this.recentDismissStreak = 0
    } else {
      entry.consecutiveNegative += rule.negDelta; entry.positiveStreak = 0
      if (outcome === 'dismissed' || outcome === 'silenced_after') {
        this.recentDismissStreak += 1; this.recentPositiveCount = 0
      }
    }
    entry.cooldownMultiplier = roundFeedbackMultiplier(entry.cooldownMultiplier * rule.factor)
    entry.lastFeedbackAt = nowMs
    const gate = this.resolveAttentionGate()
    if (supersedingTarget !== undefined && outcome !== 'ignored' && gate?.supersedeAmbientIgnored !== undefined) {
      gate.supersedeAmbientIgnored(kind, outcome, nowMs)
    } else {
      gate?.recordAmbientFeedback?.(kind, outcome, nowMs)
    }
    this.emitFeedbackStateChanged()
    return this.getCalibrationSnapshot(kind)
  }

  /**
   * Read the current self-calibrated cooldown multiplier and feedback counters for a proactive category.
   * @param kind - Proactive notice kind key.
   * @returns Current calibration snapshot (`cooldownMultiplier = 1` when uncalibrated).
   */
  getCalibrationSnapshot(kind: string): ProactiveCalibrationSnapshot {
    const cleanKind = kind.trim() || 'ambient-checkin'
    return { kind: cleanKind, ...(this.localCalibrationByKind.get(cleanKind) ?? emptyCalibration()) }
  }

  private settleExpiredNoticeIfIgnored(nowMs: number): void {
    const pending = this.activeNotice
    if (pending === undefined || pending.resolved || pending.tentativeIgnored) return
    if (nowMs >= pending.expiresAt + FEEDBACK_IGNORE_GRACE_MS) {
      this.recordNoticeFeedback('ignored', { noticeId: pending.noticeId, kind: pending.kind, nowMs })
    }
  }

  private silenceAndClearActiveNotice(): void {
    const nowMs = this.now()
    if (
      this.activeNotice !== undefined
      && (!this.activeNotice.resolved || this.activeNotice.tentativeIgnored)
      && nowMs - this.activeNotice.emittedAt <= FEEDBACK_SILENCE_WINDOW_MS
    ) {
      this.recordNoticeFeedback('silenced_after', { noticeId: this.activeNotice.noticeId, kind: this.activeNotice.kind, nowMs })
    }
    this.recentlyReplannedKeys.clear()
    drainOwnedAmbientCandidates(this.resolveAttentionGate(), 'proactive', nowMs)
    this.wakeup.clearStandalone()
    this.abortTierB()
    this.clearNotices()
  }

  /** Trigger boundary replanning when a live root Agent turn finishes. */
  onTurnEnd(): number {
    return this.replanAmbientNow({ atWorkflowBoundary: true, pulse: this.readDesktopPulse() ?? this.lastPulseSnapshot })
  }

  /** Replan queued ambient candidates against live desktop/session context and dispatch eligible notices. */
  replanAmbientNow(
    options: { readonly atWorkflowBoundary?: boolean | undefined; readonly pulse?: ProactivePulseView | undefined } = {},
  ): number {
    const nowMs = this.now(), { dayKey } = this.refreshDay(nowMs)
    if (this.isFocusBlocked(nowMs)) return 0
    const pulse = options.pulse ?? this.readDesktopPulse() ?? this.lastPulseSnapshot
    const settings = this.effectiveSettings(), rootAgent = this.resolveRootAgent()
    if (this.resolveSessionLens(rootAgent?.session.id) === 'incognito') return 0
    return runProactiveAmbientReplan({
      gate: this.resolveAttentionGate(), pulse, defaultSessionId: rootAgent?.session.id ?? null,
      allRootsIdle: this.allRootsIdle(), atWorkflowBoundary: options.atWorkflowBoundary === true, nowMs,
      recentlyDispatchedKeys: this.recentlyReplannedKeys, defaultNoticeTtlMs: this.noticeTtlMs,
      policy: settings.policy, proactivity: this.readProactivityOption?.(), isSilent: this.isSilent(),
      isPanicSilent: this.panicSilent || this.isPanicSilent(), hasActiveCall: this.hasActiveCall(), isDisposed: this.disposed,
      isPaused: pulse !== undefined && pulse.enabled && pulse.paused, isFocusSilent: !settings.enabled || settings.vibePreset === 'focus-silent',
      canEmitKind: (kind, atMs) => this.canEmitKind(kind, atMs, settings.policy),
      pushNotice: (sid, text, ttl, opts) => this.pushNotice(sid as SessionId | null, text, ttl, opts),
      ...pickDefined({ deliverNotice: this.deliverNotice }),
      pendingDeliveryRef: this.pendingDeliveryRef, now: this.now,
      isBlockedNow: () => this.disposed || this.isSilent() || this.panicSilent || this.isPanicSilent() || this.hasActiveCall(),
      recordEmitted: (noticeId, kind, atMs, recordOpts) => {
        if (kind === 'next-day-digest') this.digestSurfacedDay = dayKey
        if (kind === 'ambient-checkin' || kind === 'neglected-3h') { this.lastCheckinAt = atMs; this.refreshAmbientJitterGap(settings.vibePreset, settings.policy) }
        this.recordEmittedNotice({ noticeId, kind, emittedAt: atMs, expiresAt: atMs + this.noticeTtlMs, resolved: false, tentativeIgnored: false }, atMs, 'A', recordOpts)
      },
      resolveActionHint: kind => resolveProactiveActionHint(kind, this.readAmbientNow()?.activity),
    })
  }

  private enqueueDeferredProactive(
    kind: string,
    sessionId: SessionId | null,
    text: string,
    actions: readonly PetBubbleAction[],
    nowMs: number,
    pulse: ProactivePulseView | undefined,
  ): void {
    const settings = this.effectiveSettings()
    if (this.disposed || !settings.enabled || settings.vibePreset === 'focus-silent' || this.emittedNoticesToday >= settings.policy.healthyDailyCap) return
    if (this.isSilent() || this.panicSilent || this.isPanicSilent()
      || this.hasActiveCall() || this.readCompanionSnapshot()?.userSleeping === true) return
    enqueueProactiveDeferredCandidate({
      gate: this.resolveAttentionGate(), kind, sessionId, text, actions,
      actionHint: resolveProactiveActionHint(kind, this.readAmbientNow()?.activity),
      imageName: pickProactiveMemeImage(kind), noticeTtlMs: this.noticeTtlMs, queueTtlMs: 30 * MINUTE_MS, pulse, nowMs,
    })
  }

  /**
   * Synchronize updated settings immediately (e.g. clearing active bubbles if switched to `focus-silent`).
   * @returns Refreshed daily proactive usage snapshot.
   */
  syncSettings(): ProactiveDailyUsage {
    const settings = this.effectiveSettings()
    if (settings.vibePreset === 'focus-silent') this.silenceAndClearActiveNotice()
    this.refreshAmbientJitterGap(settings.vibePreset, settings.policy)
    this.wakeup.sync()
    return this.getDailyUsage()
  }

  private abortTierB(): void {
    const ctrl = this.inFlightTierB
    this.inFlightTierB = undefined
    ctrl?.abort(new Error('proactive tier-b aborted'))
  }

  /**
   * Immediately abort any in-flight Tier B background generation when the user starts a live turn,
   * preventing proactive whispers from competing with interactive chat latency or RPM quota.
   */
  onTurnStart(): void {
    this.abortTierB()
  }

  /**
   * Immediately abort in-flight Tier B calls and clear bubbles within `<10ms` on `avenlo/panic-silent`.
   * @param silent - Whether emergency silence is engaged.
   */
  onPanicSilent(silent: boolean): void {
    this.panicSilent = silent
    if (silent) this.silenceAndClearActiveNotice()
    else this.wakeup.sync()
  }

  /**
   * Immediately abort in-flight Tier B calls and clear bubbles when companion silence engages.
   * @param silent - Whether explicit silence is engaged.
   */
  onSilentChanged(silent: boolean): void {
    if (!silent) {
      this.panicSilent = false
      this.wakeup.sync()
      return
    }
    this.silenceAndClearActiveNotice()
  }

  private isEnvironmentQuietAndSafe(pulse: ProactivePulseView | undefined): boolean {
    if (this.disposed || this.panicSilent || this.isPanicSilent() || this.isSilent()) return false
    if (this.hasActiveCall() || !this.allRootsIdle() || this.readCompanionSnapshot()?.userSleeping === true) return false
    return !(pulse !== undefined && pulse.enabled && pulse.paused)
  }

  private surfacedDigestMap(nowMs: number): Record<string, number> {
    let persisted: Readonly<Record<string, number>> | undefined
    try {
      persisted = this.readSurfacedDigestIdsOption?.()
    } catch {
      persisted = undefined
    }
    const merged: Record<string, number> = { ...(persisted ?? {}) }
    for (const [id, at] of this.surfacedDigestIds) {
      const prev = merged[id]
      if (prev === undefined || at > prev) merged[id] = at
    }
    return pruneSurfacedDigestIds(merged, nowMs) ?? {}
  }

  private recordDigestSurfaced(id: string, atMs: number): void {
    const cleanId = id.trim()
    if (!cleanId || !Number.isFinite(atMs) || atMs < 0) return
    const nextMap: Record<string, number> = {}
    for (const [key, val] of this.surfacedDigestIds) nextMap[key] = val
    nextMap[cleanId] = atMs
    const pruned = pruneSurfacedDigestIds(nextMap, atMs)
    this.surfacedDigestIds.clear()
    if (pruned !== undefined) {
      for (const [key, val] of Object.entries(pruned)) this.surfacedDigestIds.set(key, val)
    }
    try {
      this.markDigestSurfacedOption?.(cleanId, atMs)
    } catch (error: unknown) {
      debugPetOptionalError(this.ctx, 'proactive-digest-callback', error)
    }
  }

  private resolveAttentionGate(): AmbientAttentionGate | undefined {
    if (this.attentionGate === undefined) return undefined
    return typeof this.attentionGate === 'function' ? this.attentionGate() : this.attentionGate
  }

  private canEmitAttentionGate(kind: string, nowMs: number, policy: VibePolicy): boolean {
    const gate = this.resolveAttentionGate()
    if (gate === undefined) return true
    const proactivity = this.readProactivityOption?.()
    return gate.canEmitAmbient(kind, nowMs, {
      silent: this.isSilent(), panicSilent: this.panicSilent || this.isPanicSilent(), hasActiveCall: this.hasActiveCall(),
      ...pickDefined({ proactivity }), minProactivity: 20, minGapMs: policy.minGapMs,
      maxDailyNotices: policy.healthyDailyCap, categoryCooldownMs: policy.kindCooldownMs,
    })
  }

  private canEmitKind(kind: string, nowMs: number, policy: VibePolicy): boolean {
    this.refreshDay(nowMs)
    const localCal = this.localCalibrationByKind.get(kind)
    const mult = localCal?.cooldownMultiplier ?? 1
    const effectiveMinGapMs = localCal !== undefined && localCal.consecutiveNegative >= 3 && Number.isFinite(policy.minGapMs)
      ? Math.round(policy.minGapMs * Math.min(2.5, mult))
      : policy.minGapMs
    const effectiveKindCooldownMs = Number.isFinite(policy.kindCooldownMs)
      ? Math.round(policy.kindCooldownMs * mult)
      : policy.kindCooldownMs
    if (nowMs - this.lastAnyEmitAt < effectiveMinGapMs) return false
    const prevKind = this.kindLastAt.get(kind) ?? Number.NEGATIVE_INFINITY
    if (nowMs - prevKind < effectiveKindCooldownMs) return false
    if (this.resolveAttentionGate() !== undefined) {
      return this.canEmitAttentionGate(kind, nowMs, policy)
    }
    const dailyEmitted = this.budget !== undefined
      ? Math.max(this.emittedNoticesToday, this.budget.dailyCount(nowMs))
      : this.emittedNoticesToday
    if (dailyEmitted >= policy.healthyDailyCap) return false
    if (this.budget !== undefined && !this.budget.canEmit(nowMs)) return false
    return true
  }

  private markAttemptAt(kind: string, atMs: number): void {
    this.lastAnyEmitAt = atMs
    this.kindLastAt.set(kind, atMs)
  }

  private recordEmittedNotice(
    notice: ActiveProactiveNoticeRecord, nowMs: number, tier: 'A' | 'B',
    opts?: { readonly skipArbiterRecord?: boolean; readonly trackDesktopFeedback?: boolean },
  ): void {
    const trackDesktop = opts?.trackDesktopFeedback !== false
    if (trackDesktop) this.activeNotice = notice
    if (tier === 'A') this.tierACountToday += 1
    else this.tierBTurnsToday += 1
    this.emittedNoticesToday += 1
    this.markAttemptAt(notice.kind, nowMs)
    if (opts?.skipArbiterRecord !== true) this.resolveAttentionGate()?.recordAmbientEmitted(notice.kind, nowMs)
    this.budget?.recordEmit(nowMs)
    if (trackDesktop) this.wakeup.requestEarlier(notice.expiresAt + FEEDBACK_IGNORE_GRACE_MS)
  }

  private buildTierAPayload(
    kind: string, sessionId: SessionId | null, text: string, actions: readonly PetBubbleAction[], nowMs: number,
  ) {
    const noticeId = `proactive-${kind}-${randomUUID()}`, imageName = pickProactiveMemeImage(kind)
    const rec: ActiveProactiveNoticeRecord = {
      noticeId, kind, emittedAt: nowMs, expiresAt: nowMs + this.noticeTtlMs, resolved: false, tentativeIgnored: false,
    }
    return {
      opts: { noticeId, actions, priority: 'interactive' as const, actionHint: resolveProactiveActionHint(kind), ...pickDefined({ imageName }) },
      rec,
      input: { source: 'proactive-engine' as const, category: kind, sessionId, text, ttlMs: this.noticeTtlMs, nowMs },
    }
  }

  private emitTierABubble(
    kind: string, sessionId: SessionId | null, text: string, actions: readonly PetBubbleAction[], nowMs: number,
  ): boolean {
    const { opts, rec, input } = this.buildTierAPayload(kind, sessionId, text, actions, nowMs)
    if (this.deliverNotice !== undefined) {
      if (this.pendingDeliveryRef.current !== undefined) return false
      const task = this.deliverNotice({ ...input, options: opts })
        .then((res) => { if (!this.disposed && res.delivered) this.recordEmittedNotice(rec, nowMs, 'A', { skipArbiterRecord: res.viaArbiter, trackDesktopFeedback: res.surface === 'desktop_pet' }) })
        .catch((err: unknown) => { console.warn('pet: proactive tier-a delivery failed:', err instanceof Error ? err.message : String(err)) })
        .finally(() => { if (this.pendingDeliveryRef.current === task) this.pendingDeliveryRef.current = undefined })
      this.pendingDeliveryRef.current = task
      return true
    }
    if (!this.pushNotice(sessionId, text, this.noticeTtlMs, opts)) return false
    this.recordEmittedNotice(rec, nowMs, 'A')
    return true
  }

  private async emitTierABubbleAsync(
    kind: string, sessionId: SessionId | null, text: string, actions: readonly PetBubbleAction[], nowMs: number, awayOnly = false,
  ): Promise<boolean> {
    if (this.deliverNotice === undefined) return awayOnly ? false : this.emitTierABubble(kind, sessionId, text, actions, nowMs)
    const { opts, rec, input } = this.buildTierAPayload(kind, sessionId, text, actions, nowMs)
    const res = await this.deliverNotice({ ...input, options: opts, ...(awayOnly ? { awayOnly: true } : {}) })
    if (this.disposed || !res.delivered) return false
    this.recordEmittedNotice(rec, nowMs, 'A', { skipArbiterRecord: res.viaArbiter, trackDesktopFeedback: res.surface === 'desktop_pet' })
    return true
  }

  /** Wait for any in-flight async proactive delivery to settle (for deterministic tests). */
  flushPendingDelivery(): Promise<void> { return this.pendingDeliveryRef.current ?? Promise.resolve() }

  onDesktopPulse(pulse: ProactivePulseView): boolean {
    if (this.disposed || !pulse.enabled) return false
    if (pulse.paused) { this.abortTierB(); return false }

    const nowMs = this.now()
    this.settleExpiredNoticeIfIgnored(nowMs)
    const { crossedDay, dayKey } = this.refreshDay(nowMs)
    const settings = this.effectiveSettings()

    const afkReturnTtlMs = Number.isFinite(settings.policy.minGapMs)
      ? Math.min(10 * MINUTE_MS, Math.max(3 * MINUTE_MS, settings.policy.minGapMs + 2 * MINUTE_MS))
      : 3 * MINUTE_MS
    if (this.hadAfkGap && pulse.idleMs < 15_000) {
      if (this.afkReturnedAt === undefined) this.afkReturnedAt = nowMs
      else if (nowMs - this.afkReturnedAt > afkReturnTtlMs) { this.hadAfkGap = false; this.afkReturnedAt = undefined }
    }
    const prevPulse = this.lastPulseSnapshot; this.lastPulseSnapshot = pulse
    if (settings.vibePreset === 'focus-silent' || this.panicSilent || this.isPanicSilent() || this.isSilent() || this.hasActiveCall() || this.isFocusBlocked(nowMs)) return false
    const rootAgent = this.resolveRootAgent(), sessionId = rootAgent?.session.id ?? null
    const rootLens = this.resolveSessionLens(sessionId)
    const canTriggerTierB = rootLens !== 'incognito' && (rootAgent !== undefined || this.canUseFallbackLlm())
    const prevCategory = this.lastPulseCategory, prevContinuousMs = this.lastPulseContinuousMs
    this.lastPulseCategory = pulse.category; this.lastPulseContinuousMs = pulse.continuousCategoryMs
    if (pulse.idleMs >= 10 * MINUTE_MS) { this.hadAfkGap = true; this.afkReturnedAt = undefined }
    const boundaryTransition = detectPulseBoundaryTransition(prevPulse, pulse)
    if (boundaryTransition && this.allRootsIdle() && this.replanAmbientNow({ atWorkflowBoundary: true, pulse }) > 0) return true
    const hour = new Date(nowMs).getHours(), isLateNight = hour === 23 || (hour >= 0 && hour < 5)
    if (isLateNight && pulse.continuousCategoryMs >= LATE_NIGHT_GRIND_MS && pulse.idleMs < MINUTE_MS) {
      const grindText = `都这么晚还在连轴肝呀……${this.resolvedPetName()}盯你收个尾快去睡觉，明天脑子更清醒！`
      const grindActions = quickChatPair('好啦好啦，把手上这点收个尾马上睡～', sessionId)
      const emitOrDeferLateNightGrind = (atMs: number, activeSettings: ReturnType<ProactiveEngine['effectiveSettings']>, activePulse: ProactivePulseView, prevEmitAt?: number): boolean => {
        if (this.tierACountToday >= activeSettings.policy.maxTierAPerDay) return false
        const canEmitLate = this.allRootsIdle() && this.inFlightTierB === undefined
        const dailyEmitted = this.budget !== undefined
          ? Math.max(this.emittedNoticesToday, this.budget.dailyCount(atMs))
          : this.emittedNoticesToday
        const gateOrBudgetOk = this.resolveAttentionGate() !== undefined
          ? this.canEmitAttentionGate('late-night-grind', atMs, activeSettings.policy)
          : (dailyEmitted < activeSettings.policy.healthyDailyCap && (this.budget === undefined || this.budget.canEmit(atMs)))
        const canEmitDirect = prevEmitAt === undefined
          ? this.canEmitKind('late-night-grind', atMs, activeSettings.policy)
          : (atMs - prevEmitAt >= activeSettings.policy.minGapMs
            && atMs - (this.kindLastAt.get('late-night-grind') ?? Number.NEGATIVE_INFINITY) >= activeSettings.policy.kindCooldownMs
            && (this.activeNotice === undefined || this.activeNotice.emittedAt < nowMs)
            && gateOrBudgetOk)
        if (canEmitLate && canEmitDirect) {
          return this.emitTierABubble('late-night-grind', sessionId, grindText, grindActions, atMs)
        }
        this.enqueueDeferredProactive('late-night-grind', sessionId, grindText, grindActions, atMs, activePulse)
        return false
      }
      if (this.allRootsIdle() && hour >= 1 && hour < 5 && settings.enabled && canTriggerTierB && this.canEmitTierB('late-night-anger', nowMs, settings)) {
        const prevLastAnyEmitAt = this.lastAnyEmitAt
        void this.triggerTierB('late-night-anger', rootAgent, nowMs, settings).then((outcome) => {
          if (outcome === 'emitted' || this.disposed) return
          const freshSettings = this.effectiveSettings()
          if (freshSettings.vibePreset === 'focus-silent' || this.panicSilent || this.isPanicSilent() || this.isSilent() || this.hasActiveCall()) return
          const livePulse = this.readDesktopPulse() ?? pulse
          if ((livePulse.enabled && livePulse.paused) || this.readCompanionSnapshot()?.userSleeping === true) return
          emitOrDeferLateNightGrind(Math.max(nowMs, this.now()), freshSettings, livePulse, prevLastAnyEmitAt)
        }, (error: unknown) => {
          console.warn('pet: proactive late-night tier-b failed:', error instanceof Error ? error.message : String(error))
        })
        return false
      }
      if (emitOrDeferLateNightGrind(nowMs, settings, pulse)) return true
    }
    if (!this.isEnvironmentQuietAndSafe(pulse)) return false
    const digestSelection = rootLens !== 'full' ? undefined : pickDigestHook(this.readMemoryDigest(sessionId ?? undefined), this.surfacedDigestMap(nowMs), nowMs)
    if (settings.enabled && canTriggerTierB) {
      const codingOrTerm = prevCategory === 'coding' || prevCategory === 'terminal' || prevCategory === 'docs'
      const pulseTriggers: readonly { readonly moment: ProactiveMoment; readonly ready: boolean }[] = [
        { moment: 'afk-welcome', ready: this.hadAfkGap && pulse.idleMs < 15_000 },
        {
          moment: 'focus-to-video',
          ready: codingOrTerm && prevContinuousMs >= 20 * MINUTE_MS && pulse.category === 'video'
            && !shouldHoldOffForActiveTyping('focus-to-video', pulse),
        },
        {
          moment: 'ide-terminal-stuck',
          ready: (pulse.category === 'coding' || pulse.category === 'terminal') && pulse.ideTerminalPingPong5m >= 6
            && !shouldHoldOffForActiveTyping('ide-terminal-stuck', pulse),
        },
      ]
      for (const trigger of pulseTriggers) {
        if (!trigger.ready || !this.canEmitTierB(trigger.moment, nowMs, settings)) continue
        if (trigger.moment === 'afk-welcome') { this.hadAfkGap = false; this.afkReturnedAt = undefined }
        void this.triggerTierB(trigger.moment, rootAgent, nowMs, settings, digestSelection).catch((error: unknown) => {
          console.warn('pet: proactive pulse tier-b failed:', error instanceof Error ? error.message : String(error))
        })
        return false
      }
    }
    if (crossedDay && this.digestSurfacedDay !== dayKey) {
      void this.evaluateTick().catch((error: unknown) => {
        console.warn('pet: proactive day-rollover tick failed:', error instanceof Error ? error.message : String(error))
      })
    }
    return false
  }

  private canEmitTierB(
    kind: string,
    nowMs: number,
    settings: ReturnType<ProactiveEngine['effectiveSettings']>,
  ): boolean {
    if (!settings.enabled || settings.vibePreset === 'focus-silent' || this.inFlightTierB !== undefined) return false
    if (settings.dailyMaxTurns > 0 && this.tierBTurnsToday >= settings.dailyMaxTurns) return false
    if (settings.dailyMaxTokens > 0 && this.tierBTokensToday >= settings.dailyMaxTokens) return false
    return this.canEmitKind(kind, nowMs, settings.policy)
  }

  private async tryMomentTierB(
    moment: ProactiveMoment, rootAgent: Agent | undefined, nowMs: number,
    settings: ReturnType<ProactiveEngine['effectiveSettings']>, digestSelection?: PickedDigestHook, awayOnly = false,
  ): Promise<'emitted' | 'aborted' | 'skipped'> {
    if (!this.canEmitTierB(moment, nowMs, settings)) return 'skipped'
    const outcome = await this.triggerTierB(moment, rootAgent, nowMs, settings, digestSelection, awayOnly)
    if (outcome === 'emitted') return 'emitted'
    return outcome === 'aborted' || !this.canContinueTick(rootAgent) ? 'aborted' : 'skipped'
  }

  /**
   * Periodic and post-idle evaluation checking next-day `petDigest` continuation, daily first open,
   * late-night anger, `> 3h` neglect nudges, schedule shifts, and ambient check-ins.
   * @returns `true` when either a Tier A bubble or a Tier B light opener was emitted.
   */
  async evaluateTick(): Promise<boolean> {
    if (this.inFlightTierB !== undefined) return false
    const nowMs = this.now()
    this.settleExpiredNoticeIfIgnored(nowMs)
    const { dayKey } = this.refreshDay(nowMs)
    const pulse = this.readDesktopPulse()
    const settings = this.effectiveSettings()
    if (settings.vibePreset === 'focus-silent' || this.disposed || this.panicSilent || this.isPanicSilent() || this.isSilent() || this.hasActiveCall() || this.isFocusBlocked(nowMs)) return false
    const companionBlocked = this.readCompanionSnapshot()?.userSleeping === true || (pulse !== undefined && pulse.enabled && pulse.paused)
    if (companionBlocked) return false

    const rootAgent = this.resolveRootAgent(), sessionId = rootAgent?.session.id ?? null, rootLens = this.resolveSessionLens(sessionId)
    if (rootLens === 'incognito') return false
    const digestSelection = rootLens !== 'full' ? undefined : pickDigestHook(this.readMemoryDigest(sessionId ?? undefined), this.surfacedDigestMap(nowMs), nowMs)
    const digestHook = digestSelection?.text
    const checkinThresholdMs = this.ensureAmbientJitterGap(settings.vibePreset, settings.policy)

    if (!this.allRootsIdle()) {
      const canEmitDigest = digestSelection !== undefined
        && digestHook !== undefined
        && this.digestSurfacedDay !== dayKey
        && this.tierACountToday < settings.policy.maxTierAPerDay
      const canEmitCheckin = settings.enabled
        && !isInHotChatWindow(nowMs, this.lastUserInteractionAt)
        && Math.max(0, nowMs - this.lastCheckinAt) >= checkinThresholdMs
      if (canEmitDigest) {
        this.enqueueDeferredProactive('next-day-digest', sessionId, `对了，我还记着咱们上次聊到的「${digestHook}」呢，今天要接着推进吗？`,
          quickChatPair(`来，接着聊聊「${digestHook}」的下一步吧！`, sessionId), nowMs, pulse)
      } else if (canEmitCheckin) {
        const lines = getAmbientCheckinFallbackLines(this.voiceTier())
        const line = lines[(this.tierACountToday + this.tierBTurnsToday) % lines.length] ?? lines[0]
        const checkinAction = quickChatPair(`嗨${this.resolvedPetName()}，刚好歇一会儿聊两句～`, sessionId)
        this.enqueueDeferredProactive('ambient-checkin', sessionId, line, checkinAction, nowMs, pulse)
      }
      return false
    }

    if (this.replanAmbientNow({ atWorkflowBoundary: false, pulse }) > 0) return true
    const canTriggerTierB = rootAgent !== undefined || this.canUseFallbackLlm()

    // 1. Next-day / daily digest continuation
    if (digestSelection !== undefined && digestHook !== undefined && this.digestSurfacedDay !== dayKey) {
      if (canTriggerTierB) {
        const res = await this.tryMomentTierB('next-day-continuation', rootAgent, nowMs, settings, digestSelection)
        if (res === 'emitted') {
          this.digestSurfacedDay = dayKey
          this.greetedFirstOpenDay = dayKey
          return true
        }
        if (res === 'aborted') return false
      }
      if (
        this.tierACountToday < settings.policy.maxTierAPerDay
        && this.canEmitKind('next-day-digest', nowMs, settings.policy)
        && await this.emitTierABubbleAsync('next-day-digest', sessionId, `对了，我还记着咱们上次聊到的「${digestHook}」呢，今天要接着推进吗？`, quickChatPair(`来，接着聊聊「${digestHook}」的下一步吧！`, sessionId), nowMs)
      ) {
        this.digestSurfacedDay = dayKey; this.greetedFirstOpenDay = dayKey; this.recordDigestSurfaced(digestSelection.id, nowMs)
        return true
      }
    }

    // 2. Daily first-open Tier B light opener
    if (this.greetedFirstOpenDay !== dayKey && canTriggerTierB) {
      const res = await this.tryMomentTierB('daily-first-open', rootAgent, nowMs, settings, digestSelection)
      if (res === 'emitted') {
        this.greetedFirstOpenDay = dayKey
        return true
      }
      if (res === 'aborted') return false
    }

    // 3. Late-night stay-up genuine anger (`01:00–04:59` or high companion anger)
    const hour = new Date(nowMs).getHours()
    const companion = this.readCompanionSnapshot()
    if (
      ((hour >= 1 && hour < 5) || (companion?.anger !== undefined && companion.anger >= 0.65))
      && (pulse === undefined || !pulse.enabled || pulse.idleMs < 90_000)
      && canTriggerTierB
    ) {
      const res = await this.tryMomentTierB('late-night-anger', rootAgent, nowMs, settings)
      if (res === 'emitted') return true
      if (res === 'aborted') return false
    }

    const markCheckin = (): true => {
      this.lastCheckinAt = nowMs
      this.refreshAmbientJitterGap(settings.vibePreset, settings.policy)
      return true
    }

    // 4. Neglected > 3h while user is present
    const lastNeglectedAt = this.kindLastAt.get('neglected-3h') ?? Number.NEGATIVE_INFINITY
    if (
      Math.max(0, nowMs - this.lastUserInteractionAt) >= NEGLECTED_THRESHOLD_MS
      && nowMs - lastNeglectedAt >= NEGLECTED_THRESHOLD_MS
      && (pulse === undefined || !pulse.enabled || pulse.idleMs < MINUTE_MS)
      && this.tierACountToday < settings.policy.maxTierAPerDay
    ) {
      const nText = `忙了好一阵啦，${this.resolvedPetName()}在桌角冒个泡陪你喘口气，手头还顺利吗？`
      const nActions = quickChatPair('摸摸头，刚刚一直在忙手头的事～', sessionId)
      if (this.canEmitKind('neglected-3h', nowMs, settings.policy) && await this.emitTierABubbleAsync('neglected-3h', sessionId, nText, nActions, nowMs)) {
        return markCheckin()
      }
      this.enqueueDeferredProactive('neglected-3h', sessionId, nText, nActions, nowMs, pulse)
    }

    // 5. Schedule activity transition natural sharing (respects hot-chat window & micro-pause)
    const currentActivity = this.readAmbientNow()?.activity?.trim()
    const prevAmbientActivity = this.lastAmbientActivity
    if (currentActivity !== undefined && currentActivity.length > 0) {
      const changedActivity = prevAmbientActivity !== undefined && prevAmbientActivity !== currentActivity
      this.lastAmbientActivity = currentActivity
      if (
        changedActivity && settings.enabled && canTriggerTierB
        && !isInHotChatWindow(nowMs, this.lastUserInteractionAt)
        && !shouldHoldOffForActiveTyping('schedule-shift', pulse)
        && (pulse === undefined || !pulse.enabled || pulse.idleMs < 2 * MINUTE_MS)
      ) {
        const res = await this.tryMomentTierB('schedule-shift', rootAgent, nowMs, settings, digestSelection)
        if (res === 'emitted') return markCheckin()
        if (res === 'aborted') return false
      }
    }

    // 6. Daytime gentle ambient check-in with +/-25% jitter, 90s hot-chat protection, & micro-pause hold-off
    if (
      settings.enabled
      && !isInHotChatWindow(nowMs, this.lastUserInteractionAt)
      && Math.max(0, nowMs - this.lastCheckinAt) >= checkinThresholdMs
    ) {
      const heldForTyping = shouldHoldOffForActiveTyping('ambient-checkin', pulse)
      const awayRoutable = this.deliverNotice !== undefined
        && this.resolveAttentionGate()?.hasRemoteDeliveryChannel?.() === true
        && pulse !== undefined && pulse.enabled && pulse.idleMs >= 5 * MINUTE_MS
      const awayOnly = awayRoutable && pulse.idleMs >= 2 * MINUTE_MS
      if (!heldForTyping && (pulse === undefined || !pulse.enabled || pulse.idleMs < 2 * MINUTE_MS || awayRoutable)) {
        if (canTriggerTierB) {
          const res = await this.tryMomentTierB('ambient-checkin', rootAgent, nowMs, settings, digestSelection, awayOnly)
          if (res === 'emitted') return markCheckin()
          if (res === 'aborted') return false
        }
        if (this.tierACountToday < settings.policy.maxTierAPerDay && this.canEmitKind('ambient-checkin', nowMs, settings.policy)) {
          const fallbackLines = getAmbientCheckinFallbackLines(this.voiceTier())
          const line = fallbackLines[(this.tierACountToday + this.tierBTurnsToday) % fallbackLines.length] ?? fallbackLines[0]
          if (await this.emitTierABubbleAsync('ambient-checkin', sessionId, line, quickChatPair(`嗨${this.resolvedPetName()}，刚好歇一会儿聊两句～`, sessionId), nowMs, awayOnly)) {
            return markCheckin()
          }
        }
      }
      if (this.tierACountToday < settings.policy.maxTierAPerDay) {
        const fallbackLines = getAmbientCheckinFallbackLines(this.voiceTier())
        const line = fallbackLines[(this.tierACountToday + this.tierBTurnsToday) % fallbackLines.length] ?? fallbackLines[0]
        this.enqueueDeferredProactive('ambient-checkin', sessionId, line, quickChatPair(`嗨${this.resolvedPetName()}，刚好歇一会儿聊两句～`, sessionId), nowMs, pulse)
      }
    }

    return false
  }

  private canUseFallbackLlm(): boolean { return this.ctx?.get('llm') !== undefined && resolveModelSelection(this.ctx) !== undefined }
  private canContinueTick(agent: Agent | undefined): boolean {
    if (this.disposed || this.effectiveSettings().vibePreset === 'focus-silent' || !this.isEnvironmentQuietAndSafe(this.readDesktopPulse())) return false
    return agent !== undefined ? agent.status === 'idle' : this.allRootsIdle()
  }

  private safeReadLearningHighlights(
    sessionId: string | undefined,
    nowMs: number,
  ): readonly ProactiveLearningHighlight[] {
    try {
      const items: readonly ProactiveLearningHighlight[] = this.readLearningHighlights(sessionId, nowMs)
      const raw: unknown = items
      return Array.isArray(raw) ? items : []
    } catch {
      return []
    }
  }

  private async triggerTierB(
    moment: ProactiveMoment, agent: Agent | undefined, nowMs: number,
    settings: ReturnType<ProactiveEngine['effectiveSettings']>, digestSelection?: PickedDigestHook, awayOnly = false,
  ): Promise<'emitted' | 'skipped' | 'aborted'> {
    const sessionLens = this.resolveSessionLens(agent?.session.id), digestHook = sessionLens === 'full' ? digestSelection?.text : undefined
    if (this.inFlightTierB !== undefined) return 'aborted'
    if (agent !== undefined ? agent.status !== 'idle' : !this.allRootsIdle()) return 'aborted'
    if (sessionLens === 'incognito' || this.isFocusBlocked(nowMs)) return 'skipped'
    const ctrl = new AbortController()
    const isAborted = (): boolean => ctrl.signal.aborted
    this.inFlightTierB = ctrl
    const tierBTimer = setTimeout(() => { ctrl.abort(new Error('proactive tier-b timeout')) }, TIER_B_TIMEOUT_MS)
    tierBTimer.unref()

    let permit: Awaited<ReturnType<typeof checkPetBackgroundLlmPermit>> | undefined
    let llmAttempts = 0, abortedPromptAttempts = 0, permitSettled = false
    let promptByMoment = '', completedText: string | undefined
    const settleOrReleasePermit = (outputText = completedText): void => {
      const granted = permit
      if (granted === undefined || permitSettled) return
      permitSettled = true
      const arbiter = this.resolveAttentionGate()
      if (llmAttempts > 0 && outputText !== undefined) {
        const spent = estimateTokens(promptByMoment) * llmAttempts + estimateTokens(outputText)
        this.tierBTokensToday = settings.dailyMaxTokens > 0
          ? Math.min(settings.dailyMaxTokens, this.tierBTokensToday + spent)
          : (this.tierBTokensToday + spent)
        recordPetBackgroundLlmUsage({ ctx: this.ctx, arbiter, tokens: spent, nowMs: this.now(), reservationId: granted.reservationId })
      } else {
        if (abortedPromptAttempts > 0 && promptByMoment.length > 0) {
          const spent = estimateTokens(promptByMoment) * abortedPromptAttempts
          this.tierBTokensToday = settings.dailyMaxTokens > 0
            ? Math.min(settings.dailyMaxTokens, this.tierBTokensToday + spent) : (this.tierBTokensToday + spent)
        }
        releasePetBackgroundLlmPermit({ ctx: this.ctx, arbiter, reservationId: granted.reservationId, nowMs: this.now() })
      }
    }
    try {
      // Per-moment permit acquisition belongs to the guarded lifecycle: an arbitration failure
      // must release the Tier B latch and the permit instead of wedging the engine forever.
      permit = await raceWithAbort(checkPetBackgroundLlmPermit({
        ctx: this.ctx, agent, arbiter: this.resolveAttentionGate(), kind: 'pet-proactive',
        sessionId: agent?.session.id ?? null, estimatedTokens: TIER_B_MAX_TOKENS, signal: ctrl.signal, nowMs,
      }), ctrl.signal)
      if (!permit.allowed) return 'skipped'
      if (isAborted() || !this.canContinueTick(agent)) return 'aborted'
      const companion = this.readCompanionSnapshot()
      const personaContext = this.readPersonaContext(agent?.session.id, nowMs, sessionLens), ambient = this.readAmbientNow()
      const unifiedIntents = this.getUnifiedProspectiveIntents(agent?.session.id, nowMs)
      const nonDuplicateIntents = digestSelection === undefined ? unifiedIntents
        : unifiedIntents.filter(intent => intent.id !== `mem:${digestSelection.id}` && !isNearDuplicateIntent(intent.text, digestSelection.text))
      const primaryIntent = nonDuplicateIntents[0]
      const prospectiveIntentNote = nonDuplicateIntents.length > 0 ? formatProspectiveIntentNote(nonDuplicateIntents, 2) : undefined
      const learningHighlights = moment === 'next-day-continuation' || moment === 'afk-welcome' || moment === 'ambient-checkin'
        ? this.safeReadLearningHighlights(agent?.session.id, nowMs) : []
      const petName = this.resolvedPetName(), recentOpener = this.recentTierBLines.at(-1)
      promptByMoment = buildTierBPrompt({
        moment, petName, nowMs, lastUserInteractionAt: this.lastUserInteractionAt,
        ...pickDefined({
          personaContext: personaContext || undefined, moodLabel: companion?.moodLabel || undefined,
          ambientActivity: ambient?.activity || undefined, ambientSummary: ambient?.summary || undefined,
          digestHook: digestHook || undefined, learningHighlights: learningHighlights.length > 0 ? learningHighlights : undefined,
          prospectiveIntentNote: prospectiveIntentNote || undefined, recentOpener: recentOpener || undefined,
        }),
      })
      let rawText: string | undefined
      const callCtx = this.ctx ?? agent?.ctx
      if (callCtx !== undefined && !ctrl.signal.aborted
        && (agent !== undefined ? agent.status === 'idle' : this.allRootsIdle())) {
        const fallback = await raceWithAbort(this.generateFallbackTierB(callCtx, agent, promptByMoment, ctrl.signal), ctrl.signal)
        llmAttempts += fallback.attempts
        rawText = fallback.text
        if (rawText === undefined && isAborted()) abortedPromptAttempts += 1
      }
      if (rawText !== undefined && rawText.trim().length > 0) completedText = rawText.trim()
      if (isAborted() || !this.canContinueTick(agent)) return 'aborted'
      const completedAt = Math.max(nowMs, this.now())
      this.refreshDay(completedAt)
      const completedDay = localDayKey(completedAt)
      if (rawText === undefined) {
        this.markAttemptAt(moment, completedAt)
        return 'skipped'
      }

      const trimmed = rawText.trim()
      settleOrReleasePermit(completedText)

      const recordSkipOrEmpty = (): void => {
        this.tierBTurnsToday += 1
        this.markAttemptAt(moment, completedAt)
        if (moment === 'daily-first-open') {
          this.greetedFirstOpenDay = completedDay
        } else if (moment === 'next-day-continuation') {
          this.digestSurfacedDay = completedDay
          this.greetedFirstOpenDay = completedDay
        }
      }

      if (!trimmed || trimmed.includes('[SKIP]')) {
        recordSkipOrEmpty()
        return 'skipped'
      }
      const line = extractPetChatReplyText(trimmed)
      if (line === undefined || !line.trim()) {
        recordSkipOrEmpty()
        return 'skipped'
      }

      const draft = buildProactiveQuickChatDraft({
        moment,
        petName,
        ...pickDefined({ digestHook }),
      })

      if (!this.canEmitKind(moment, completedAt, this.effectiveSettings().policy)) {
        this.tierBTurnsToday += 1
        this.markAttemptAt(moment, completedAt)
        return 'skipped'
      }

      // Strictly publish via silent bubble or cross-device arbiter (NEVER unsolicited TTS!)
      const imageName = pickProactiveMemeImage(moment), noticeId = `proactive-tierb-${moment}-${randomUUID()}`
      const noticeOpts = {
        noticeId, actions: quickChatPair(draft, agent?.session.id ?? null), priority: 'interactive' as const,
        actionHint: resolveProactiveActionHint(moment, ambient?.activity), ...pickDefined({ imageName }),
      }
      let surfaced = false, skipArbiterRecord = false, deliveredOnDesktop = true
      if (this.deliverNotice !== undefined) {
        const res = await this.deliverNotice({
          source: 'proactive-engine', category: moment, sessionId: agent?.session.id ?? null, text: line, ttlMs: this.noticeTtlMs, options: noticeOpts, nowMs: completedAt, ...(awayOnly ? { awayOnly: true } : {}),
        })
        surfaced = res.delivered; skipArbiterRecord = res.viaArbiter; deliveredOnDesktop = res.surface === 'desktop_pet'
      } else {
        surfaced = awayOnly ? false : this.pushNotice(agent?.session.id ?? null, line, this.noticeTtlMs, noticeOpts)
      }
      if (!surfaced) { this.markAttemptAt(moment, completedAt); return 'skipped' }
      const attachedIntentId = prospectiveIntentNote !== undefined ? primaryIntent?.id : undefined
      this.recordEmittedNotice({
        noticeId, kind: moment, emittedAt: completedAt, expiresAt: completedAt + this.noticeTtlMs,
        ...pickDefined({ intentId: attachedIntentId }), resolved: false, tentativeIgnored: false,
      }, completedAt, 'B', { skipArbiterRecord, trackDesktopFeedback: deliveredOnDesktop })
      this.recentTierBLines.push(line)
      if (this.recentTierBLines.length > 5) this.recentTierBLines.shift()
      if (digestSelection !== undefined) this.recordDigestSurfaced(digestSelection.id, completedAt)
      if (deliveredOnDesktop) this.onSyncPetAction?.()
      return 'emitted'
    } catch {
      if (isAborted() && llmAttempts === 0 && promptByMoment.length > 0) abortedPromptAttempts += 1
      if (isAborted() || !this.canContinueTick(agent)) return 'aborted'
      this.markAttemptAt(moment, this.now())
      return 'skipped'
    } finally {
      clearTimeout(tierBTimer)
      settleOrReleasePermit()
      if (this.inFlightTierB === ctrl) this.inFlightTierB = undefined
    }
  }

  private async generateFallbackTierB(
    callCtx: Context,
    agent: Agent | undefined,
    prompt: string,
    signal: AbortSignal,
  ): Promise<{ readonly text: string | undefined; readonly attempts: number }> {
    if (resolveModelSelection(callCtx, agent) === undefined) {
      return { text: undefined, attempts: 0 }
    }
    const stillIdle = (): boolean => (agent !== undefined ? agent.status === 'idle' : this.allRootsIdle())
    const system = [
      `你是陪伴用户的桌宠${this.resolvedPetName()}，一切以用户真实体验为准；搭子自身的模拟日程仅是虚拟背景，`,
      '绝不与用户正在做的事或双方真实共同经历混淆，不编造未发生的共同活动。只回复 1-2 句适合直接朗读的自然纯口语',
      '（不超过 50 字，禁写括号动作描写、颜文字或 Markdown）；不适合打扰时只回复 [SKIP]。严禁调用工具。',
    ].join('')
    const res = await runPetLlmFallbackStream({
      ctx: callCtx, agent, system,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      budgets: [TIER_B_MAX_TOKENS, TIER_B_RETRY_TOKENS],
      signal, acceptMaxTokensFinish: true,
      shouldContinue: () => !signal.aborted && stillIdle(),
      backgroundPermit: { kind: 'pet-proactive', alreadyAcquired: true },
    })
    return { text: res.text, attempts: res.attempts }
  }

  /** Stop scheduled wakeup tasks and abort any in-flight Tier B request cleanly. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true; this.abortTierB(); this.wakeup.dispose()
  }
}

export {
  computeRelationshipTimingFactor, HOUR_MS, MINUTE_MS, NEGLECTED_THRESHOLD_MS,
  scaleVibePolicyByRelationship, VIBE_POLICIES, type RelationshipCadenceSignal,
} from './proactive-timing.ts'
export type { ProactiveLearningHighlight, ProactiveMoment } from './proactive-prompts.ts'
export type { ProactiveFeedbackOutcome } from './inner-state-notices.ts'
export {
  buildUnifiedProspectiveIntents, formatProspectiveIntentNote,
  type ProspectiveIntentInput, type ProspectiveIntentItem, type ProspectiveIntentSource, type ProspectiveTriggerCue,
} from './prospective-intents.ts'
