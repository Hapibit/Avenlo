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
import type { PetBubbleAction } from './desktop.ts'
import { MEME_DESCRIPTIONS } from './meme-descriptions.ts'
import { pickLowReasoningEffort, readCompanionPersonaContext, readOptionalService } from './ephemeral-chat.ts'
import type { AmbientAttentionGate, ProactiveFeedbackOutcome, ProactiveNoticeBudget } from './inner-state-notices.ts'
import {
  buildUnifiedProspectiveIntents,
  formatProspectiveIntentNote,
  isNearDuplicateIntent,
  type ProspectiveIntentItem,
} from './prospective-intents.ts'
import {
  buildProactiveQuickChatDraft,
  buildTierBPrompt,
  DIGEST_HOOK_COOLDOWN_MS,
  getAmbientCheckinFallbackLines,
  pickDigestHook,
  quickChatPair,
  resolveProactiveActionHint,
  type CompanionVoiceTier,
  type PickedDigestHook,
  type ProactiveDigestItem,
  type ProactiveLearningHighlight,
  type ProactiveMoment,
} from './proactive-prompts.ts'
import {
  applyNaturalJitter,
  isInHotChatWindow,
  LATE_NIGHT_GRIND_MS,
  MINUTE_MS,
  NEGLECTED_THRESHOLD_MS,
  shouldHoldOffForActiveTyping,
  VIBE_POLICIES,
  type VibePolicy,
} from './proactive-timing.ts'
import { proactiveChatSettings, pruneSurfacedDigestIds } from './state.ts'
import { extractPetChatReplyText } from './store.ts'
import type { PetNoticeActionHint, PetProfile, PetVibePreset } from './types.ts'

const DEFAULT_NOTICE_TTL_MS = 14_000
const TIER_B_MAX_TOKENS = 512
const TIER_B_RETRY_TOKENS = 1536

function pickProactiveMemeImage(kind: string): string | undefined {
  let candidate: string
  if (kind === 'late-night-grind' || kind === 'late-night-anger') {
    candidate = '压力一只大肥鱼'
  } else if (kind === 'neglected-3h') {
    candidate = '吃白饭的大肥鱼'
  } else if (kind === 'ide-stuck') {
    candidate = '黎曼猜想没证明喵'
  } else if (kind === 'video-tease' || kind === 'video-after-work' || kind === 'idle-rest') {
    candidate = '就一碗'
  } else if (kind === 'first-open' || kind === 'welcome-back' || kind === 'next-day-digest' || kind === 'ambient-checkin') {
    candidate = 'Ciallo'
  } else {
    candidate = '可爱'
  }
  return Object.hasOwn(MEME_DESCRIPTIONS, candidate) ? candidate : undefined
}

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

interface StoredLocalCalibration {
  cooldownMultiplier: number
  consecutiveNegative: number
  positiveStreak: number
  replied: number
  dismissed: number
  ignored: number
  silencedAfter: number
  lastFeedbackAt?: number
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

const MIN_FEEDBACK_MULTIPLIER = 0.65
const MAX_FEEDBACK_MULTIPLIER = 4.0
const FEEDBACK_REPLY_WINDOW_MS = 5 * MINUTE_MS
const FEEDBACK_SILENCE_WINDOW_MS = 10 * MINUTE_MS
const FEEDBACK_IGNORE_GRACE_MS = 30_000

function roundFeedbackMultiplier(value: number): number {
  const clamped = Math.max(MIN_FEEDBACK_MULTIPLIER, Math.min(MAX_FEEDBACK_MULTIPLIER, value))
  return Math.round(clamped * 1000) / 1000
}

function readOptionalDefaultModel(ctx: Context | undefined): { provider: string; model: string } | undefined {
  if (ctx === undefined) return undefined
  const raw = readOptionalService(ctx, 'agentDefaultModel')
  if (typeof raw !== 'object' || raw === null) return undefined
  const currentSel: unknown = Reflect.get(raw, 'currentSelection')
  if (typeof currentSel !== 'function') return undefined
  const sel: unknown = Reflect.apply(currentSel as () => unknown, raw, [])
  if (typeof sel !== 'object' || sel === null) return undefined
  const providerRaw: unknown = Reflect.get(sel, 'provider')
  const modelRaw: unknown = Reflect.get(sel, 'model')
  const provider = typeof providerRaw === 'string' ? providerRaw.trim() : ''
  const model = typeof modelRaw === 'string' ? modelRaw.trim() : ''
  return provider && model ? { provider, model } : undefined
}

function localDayKey(epochMs: number): string {
  const date = new Date(epochMs)
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`
}

function estimateTokens(text: string): number {
  const chars = Array.from(text).length
  return Math.max(16, Math.min(TIER_B_MAX_TOKENS + 64, Math.ceil(chars * 0.85) + 48))
}

function inferProactiveKindFromNoticeId(noticeId: string | undefined): string | undefined {
  const clean = noticeId?.trim()
  if (!clean || !clean.startsWith('proactive-')) return undefined
  const withoutPrefix = clean.startsWith('proactive-tierb-')
    ? clean.slice('proactive-tierb-'.length)
    : clean.slice('proactive-'.length)
  const withoutUuid = withoutPrefix.replace(/-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, '')
  return withoutUuid.length > 0 && withoutUuid !== withoutPrefix ? withoutUuid : undefined
}

function isAgentIdle(agent: Agent): boolean {
  return agent.status === 'idle'
}

function isSignalAborted(signal: AbortSignal): boolean {
  return signal.aborted
}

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
  readonly readPersonaContext?: (sessionId?: string, nowMs?: number) => string | undefined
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
    readonly duePromises?: readonly (string | { readonly id?: string; readonly text: string; readonly targetDate?: string })[]
  } | undefined
  /** Optional reader returning upcoming owner todos (`<= 2` items). */
  readonly readUpcomingTodos?: () => readonly { readonly id?: string; readonly text: string; readonly dueAt: number | null }[]
  /** Optional reader returning recent cross-session learning highlights (`confused` / `aha` / `explored`). */
  readonly readLearningHighlights?: (sessionId?: string, nowMs?: number) => readonly ProactiveLearningHighlight[]
  /** Silent bubble publisher (strictly zero unsolicited TTS). */
  readonly pushNotice: (
    sessionId: SessionId | null,
    text: string,
    ttlMs: number,
    options?: {
      noticeId?: string
      actions?: readonly PetBubbleAction[]
      priority?: 'normal' | 'interactive'
      actionHint?: PetNoticeActionHint
      imageName?: string
    },
  ) => boolean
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
  private readonly readPersonaContext: (sessionId?: string, nowMs?: number) => string | undefined
  private readonly readCompanionSnapshot: NonNullable<ProactiveEngineOptions['readCompanionSnapshot']>
  private readonly readMemoryDigest: NonNullable<ProactiveEngineOptions['readMemoryDigest']>
  private readonly readProactivityOption: (() => number | undefined) | undefined
  private readonly readAmbientNow: NonNullable<ProactiveEngineOptions['readAmbientNow']>
  private readonly readUpcomingTodos: NonNullable<ProactiveEngineOptions['readUpcomingTodos']>
  private readonly readLearningHighlights: NonNullable<ProactiveEngineOptions['readLearningHighlights']>
  private readonly pushNotice: ProactiveEngineOptions['pushNotice']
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
  private greetedFirstOpenDay: string | undefined
  private digestSurfacedDay: string | undefined
  private lastPulseCategory: string | undefined
  private lastPulseContinuousMs = 0
  private hadAfkGap = false
  private afkReturnedAt: number | undefined
  private lastAmbientActivity: string | undefined
  private readonly recentTierBLines: string[] = []

  private panicSilent = false
  private disposed = false
  private inFlightTierB: AbortController | undefined
  private pollTimer: ReturnType<typeof setInterval> | undefined

  /**
   * Create a new proactive companion engine.
   * @param options - Context readers, policies, and bubble callbacks.
   */
  constructor(options: ProactiveEngineOptions) {
    this.ctx = options.ctx
    this.now = options.now ?? Date.now
    this.rng = options.rng ?? Math.random
    this.noticeTtlMs = options.noticeTtlMs ?? DEFAULT_NOTICE_TTL_MS
    this.budget = options.budget
    this.attentionGate = options.attentionGate
    this.voiceTier = options.voiceTier ?? (() => 'playful')
    this.readProfile = options.readProfile
    this.allRootsIdle = options.allRootsIdle
    this.resolveRootAgent = options.resolveRootAgent
    this.isSilent = options.isSilent
    this.isPanicSilent = options.isPanicSilent ?? (() => false)
    this.hasActiveCall = options.hasActiveCall ?? (() => false)
    this.readDesktopPulse = options.readDesktopPulse ?? (() => undefined)
    const ctx = options.ctx
    this.readPersonaContext = options.readPersonaContext ?? (
      ctx !== undefined ? (sessionId, nowMs) => readCompanionPersonaContext(ctx, sessionId, nowMs) : () => undefined
    )
    this.readCompanionSnapshot = options.readCompanionSnapshot ?? (() => undefined)
    this.readMemoryDigest = options.readMemoryDigest ?? (() => undefined)
    this.readProactivityOption = options.readProactivity
    this.readAmbientNow = options.readAmbientNow ?? (() => undefined)
    this.readUpcomingTodos = options.readUpcomingTodos ?? (() => [])
    this.readLearningHighlights = options.readLearningHighlights ?? (() => [])
    this.pushNotice = options.pushNotice
    this.clearNotices = options.clearNotices
    this.onSyncPetAction = options.onSyncPetAction
    this.readSurfacedDigestIdsOption = options.readSurfacedDigestIds
    this.markDigestSurfacedOption = options.markDigestSurfaced
    this.onFeedbackStateChangedOption = options.onFeedbackStateChanged
    if (options.initialFeedbackState !== undefined) {
      this.hydrateFeedbackState(options.initialFeedbackState)
    }

    const startNow = this.now()
    this.lastUserInteractionAt = startNow
    this.lastCheckinAt = startNow
    this.currentDayKey = localDayKey(startNow)
    this.lastKnownDayKey = this.currentDayKey

    const pollIntervalMs = options.pollIntervalMs ?? MINUTE_MS
    if (pollIntervalMs > 0) {
      this.pollTimer = setInterval(() => {
        void this.evaluateTick()
      }, pollIntervalMs)
      this.pollTimer.unref()
    }
  }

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
    return {
      ...resolved,
      policy: VIBE_POLICIES[resolved.vibePreset],
    }
  }

  private ensureAmbientJitterGap(preset: PetVibePreset, policy: VibePolicy): number {
    if (this.nextAmbientCheckinGapMs === undefined || this.lastAmbientPreset !== preset) {
      this.lastAmbientPreset = preset
      this.nextAmbientCheckinGapMs = applyNaturalJitter(policy.ambientCheckinIdleMs, this.rng)
    }
    return this.nextAmbientCheckinGapMs
  }

  private refreshAmbientJitterGap(preset: PetVibePreset, policy: VibePolicy): void {
    this.lastAmbientPreset = preset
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
  }

  /**
   * Build the unified, deduplicated Pro-Memory prospective intent view uniting
   * `companion` promises, `pet` todos, and `memory` promises (filtering out one-shot retired intents).
   * @param sessionId - Optional active root Session identifier.
   * @param nowMs - Optional evaluation timestamp in Unix milliseconds.
   * @returns Deduplicated, cue-annotated prospective intents sorted by urgency.
   */
  getUnifiedProspectiveIntents(sessionId?: string, nowMs = this.now()): readonly ProspectiveIntentItem[] {
    const ambient = this.readAmbientNow()
    const digest = this.readMemoryDigest(sessionId)
    const surfaced = this.surfacedDigestMap(nowMs)
    const isDigestCooling = (rawId: string | undefined, rawText: string): boolean => {
      const cleaned = rawText.replaceAll(/[\x00-\x1f\x7f]/gu, ' ').replaceAll(/\s+/gu, ' ').trim()
      const bounded = Array.from(cleaned).slice(0, 36).join('')
      const key = typeof rawId === 'string' && rawId.trim().length > 0 ? rawId.trim() : `legacy:${bounded}`
      const surfacedAt = Object.hasOwn(surfaced, key) ? surfaced[key] : undefined
      return surfacedAt !== undefined && Number.isFinite(surfacedAt) && nowMs - surfacedAt < DIGEST_HOOK_COOLDOWN_MS
    }
    const memoryPromises: { id?: string; text: string }[] = []
    if (digest?.items !== undefined && digest.items.length > 0) {
      for (const item of digest.items) {
        if (item.kind === 'promise' && !isDigestCooling(item.id, item.text)) {
          memoryPromises.push({ id: item.id, text: item.text })
        }
      }
    } else if (digest?.promises !== undefined) {
      for (const text of digest.promises) {
        if (!isDigestCooling(undefined, text)) {
          memoryPromises.push({ text })
        }
      }
    }
    return buildUnifiedProspectiveIntents({
      ...(ambient?.duePromises === undefined ? {} : { companionPromises: ambient.duePromises }),
      petTodos: this.readUpcomingTodos(),
      memoryPromises,
      retiredIntentIds: this.retiredIntentIds,
      nowMs,
      maxItems: 5,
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
    this.retiredIntentIds.add(clean)
    while (this.retiredIntentIds.size > 64) {
      const oldest = this.retiredIntentIds.values().next()
      if (oldest.done) break
      this.retiredIntentIds.delete(oldest.value)
    }
    if (!alreadyRetired) {
      this.emitFeedbackStateChanged()
    }
  }

  /**
   * Export a bounded, serializable snapshot of Pro-Memory calibration and retired intents.
   * @returns Serializable feedback state version 1 snapshot.
   */
  exportFeedbackState(): ProactiveFeedbackState {
    const calibration: ProactiveCalibrationSnapshot[] = []
    for (const kind of this.localCalibrationByKind.keys()) {
      calibration.push(this.getCalibrationSnapshot(kind))
    }
    return {
      version: 1,
      calibration,
      retiredIntentIds: [...this.retiredIntentIds],
    }
  }

  /** Restore persisted Pro-Memory feedback calibration and retired intents across restarts. */
  private hydrateFeedbackState(state: ProactiveFeedbackState): void {
    const version: number = state.version
    if (version !== 1) return
    for (const snap of state.calibration) {
      const cleanKind = snap.kind.trim()
      if (!cleanKind || this.localCalibrationByKind.has(cleanKind)) continue
      this.localCalibrationByKind.set(cleanKind, {
        cooldownMultiplier: roundFeedbackMultiplier(snap.cooldownMultiplier),
        consecutiveNegative: Math.max(0, Math.trunc(snap.consecutiveNegative)),
        positiveStreak: Math.max(0, Math.trunc(snap.positiveStreak)),
        replied: Math.max(0, Math.trunc(snap.replied)),
        dismissed: Math.max(0, Math.trunc(snap.dismissed)),
        ignored: Math.max(0, Math.trunc(snap.ignored)),
        silencedAfter: Math.max(0, Math.trunc(snap.silencedAfter)),
        ...(snap.lastFeedbackAt !== undefined && Number.isFinite(snap.lastFeedbackAt)
          ? { lastFeedbackAt: snap.lastFeedbackAt }
          : {}),
      })
      if (this.localCalibrationByKind.size >= 64) break
    }
    for (const rawId of state.retiredIntentIds) {
      const clean = rawId.trim()
      if (!clean) continue
      this.retiredIntentIds.add(clean)
      if (this.retiredIntentIds.size >= 64) break
    }
    this.syncCalibrationToAttentionGate()
  }

  /** Push locally hydrated calibration state into an attached `AttentionGate`. */
  syncCalibrationToAttentionGate(): void {
    const gate = this.resolveAttentionGate()
    if (gate?.hydrateAmbientCalibration === undefined || this.localCalibrationByKind.size === 0) return
    gate.hydrateAmbientCalibration(
      [...this.localCalibrationByKind.keys()].map((kind) => {
        const snap = this.getCalibrationSnapshot(kind)
        return {
          category: snap.kind,
          cooldownMultiplier: snap.cooldownMultiplier,
          consecutiveNegative: snap.consecutiveNegative,
          positiveStreak: snap.positiveStreak,
          replied: snap.replied,
          dismissed: snap.dismissed,
          ignored: snap.ignored,
          silencedAfter: snap.silencedAfter,
          ...(snap.lastFeedbackAt === undefined ? {} : { lastFeedbackAt: snap.lastFeedbackAt }),
        }
      }),
    )
  }

  private emitFeedbackStateChanged(): void {
    if (this.onFeedbackStateChangedOption === undefined) return
    try {
      this.onFeedbackStateChangedOption(this.exportFeedbackState())
    } catch {
      /* ignore optional persistence failures */
    }
  }

  private markNoticeResolved(noticeId: string | undefined): void {
    const clean = noticeId?.trim()
    if (!clean) return
    this.resolvedNoticeIds.add(clean)
    while (this.resolvedNoticeIds.size > 64) {
      const oldest = this.resolvedNoticeIds.values().next()
      if (oldest.done) break
      this.resolvedNoticeIds.delete(oldest.value)
    }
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
      entry = {
        cooldownMultiplier: 1,
        consecutiveNegative: 0,
        positiveStreak: 0,
        replied: 0,
        dismissed: 0,
        ignored: 0,
        silencedAfter: 0,
      }
      this.localCalibrationByKind.set(kind, entry)
      while (this.localCalibrationByKind.size > 64) {
        const oldest = this.localCalibrationByKind.keys().next()
        if (oldest.done) break
        this.localCalibrationByKind.delete(oldest.value)
      }
    }

    if (supersedingTarget !== undefined) {
      if (entry.ignored > 0 && supersedingTarget.ignoredRollback !== undefined) {
        entry.ignored -= 1
        entry.cooldownMultiplier = supersedingTarget.ignoredRollback.cooldownMultiplier
        entry.consecutiveNegative = supersedingTarget.ignoredRollback.consecutiveNegative
        entry.positiveStreak = supersedingTarget.ignoredRollback.positiveStreak
      }
      supersedingTarget.tentativeIgnored = false
      delete supersedingTarget.ignoredRollback
      supersedingTarget.resolved = true
      if (outcome === 'replied' && supersedingTarget.intentId !== undefined) {
        this.retiredIntentIds.add(supersedingTarget.intentId)
        while (this.retiredIntentIds.size > 64) {
          const oldest = this.retiredIntentIds.values().next()
          if (oldest.done) break
          this.retiredIntentIds.delete(oldest.value)
        }
      }
      this.markNoticeResolved(supersedingTarget.noticeId)
    } else if (matchedActive !== undefined) {
      if (outcome === 'ignored') {
        matchedActive.ignoredRollback = {
          cooldownMultiplier: entry.cooldownMultiplier,
          consecutiveNegative: entry.consecutiveNegative,
          positiveStreak: entry.positiveStreak,
        }
        matchedActive.tentativeIgnored = true
      } else {
        matchedActive.resolved = true
        matchedActive.tentativeIgnored = false
        this.markNoticeResolved(matchedActive.noticeId)
        if (outcome === 'replied' && matchedActive.intentId !== undefined) {
          this.retiredIntentIds.add(matchedActive.intentId)
          while (this.retiredIntentIds.size > 64) {
            const oldest = this.retiredIntentIds.values().next()
            if (oldest.done) break
            this.retiredIntentIds.delete(oldest.value)
          }
        }
      }
    } else if (outcome !== 'ignored') {
      this.markNoticeResolved(cleanNoticeId)
    }

    switch (outcome) {
      case 'replied':
        entry.replied += 1
        entry.positiveStreak += 1
        entry.consecutiveNegative = 0
        entry.cooldownMultiplier = roundFeedbackMultiplier(entry.cooldownMultiplier * 0.85)
        break
      case 'dismissed':
        entry.dismissed += 1
        entry.consecutiveNegative += 1
        entry.positiveStreak = 0
        entry.cooldownMultiplier = roundFeedbackMultiplier(entry.cooldownMultiplier * 1.5)
        break
      case 'ignored':
        entry.ignored += 1
        entry.consecutiveNegative += 1
        entry.positiveStreak = 0
        entry.cooldownMultiplier = roundFeedbackMultiplier(entry.cooldownMultiplier * 1.2)
        break
      case 'silenced_after':
        entry.silencedAfter += 1
        entry.consecutiveNegative += 2
        entry.positiveStreak = 0
        entry.cooldownMultiplier = roundFeedbackMultiplier(entry.cooldownMultiplier * 2.0)
        break
    }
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
    const entry = this.localCalibrationByKind.get(cleanKind)
    if (entry === undefined) {
      return {
        kind: cleanKind,
        cooldownMultiplier: 1,
        consecutiveNegative: 0,
        positiveStreak: 0,
        replied: 0,
        dismissed: 0,
        ignored: 0,
        silencedAfter: 0,
      }
    }
    return {
      kind: cleanKind,
      cooldownMultiplier: entry.cooldownMultiplier,
      consecutiveNegative: entry.consecutiveNegative,
      positiveStreak: entry.positiveStreak,
      replied: entry.replied,
      dismissed: entry.dismissed,
      ignored: entry.ignored,
      silencedAfter: entry.silencedAfter,
      ...(entry.lastFeedbackAt === undefined ? {} : { lastFeedbackAt: entry.lastFeedbackAt }),
    }
  }

  private settleExpiredNoticeIfIgnored(nowMs: number): void {
    const pending = this.activeNotice
    if (pending === undefined || pending.resolved || pending.tentativeIgnored) return
    if (nowMs >= pending.expiresAt + FEEDBACK_IGNORE_GRACE_MS) {
      this.recordNoticeFeedback('ignored', { noticeId: pending.noticeId, kind: pending.kind, nowMs })
    }
  }

  /**
   * Synchronize updated settings immediately (e.g. clearing active bubbles if switched to `focus-silent`).
   * @returns Refreshed daily proactive usage snapshot.
   */
  syncSettings(): ProactiveDailyUsage {
    const settings = this.effectiveSettings()
    if (settings.vibePreset === 'focus-silent') {
      const nowMs = this.now()
      if (
        this.activeNotice !== undefined
        && (!this.activeNotice.resolved || this.activeNotice.tentativeIgnored)
        && nowMs - this.activeNotice.emittedAt <= FEEDBACK_SILENCE_WINDOW_MS
      ) {
        this.recordNoticeFeedback('silenced_after', { noticeId: this.activeNotice.noticeId, kind: this.activeNotice.kind, nowMs })
      }
      this.abortTierB()
      this.clearNotices()
    }
    this.refreshAmbientJitterGap(settings.vibePreset, settings.policy)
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
    if (!silent) return
    const nowMs = this.now()
    if (
      this.activeNotice !== undefined
      && (!this.activeNotice.resolved || this.activeNotice.tentativeIgnored)
      && nowMs - this.activeNotice.emittedAt <= FEEDBACK_SILENCE_WINDOW_MS
    ) {
      this.recordNoticeFeedback('silenced_after', { noticeId: this.activeNotice.noticeId, kind: this.activeNotice.kind, nowMs })
    }
    this.abortTierB()
    this.clearNotices()
  }

  /**
   * Immediately abort in-flight Tier B calls and clear bubbles when companion silence engages.
   * @param silent - Whether explicit silence is engaged.
   */
  onSilentChanged(silent: boolean): void {
    if (!silent) {
      this.panicSilent = false
      return
    }
    const nowMs = this.now()
    if (
      this.activeNotice !== undefined
      && (!this.activeNotice.resolved || this.activeNotice.tentativeIgnored)
      && nowMs - this.activeNotice.emittedAt <= FEEDBACK_SILENCE_WINDOW_MS
    ) {
      this.recordNoticeFeedback('silenced_after', { noticeId: this.activeNotice.noticeId, kind: this.activeNotice.kind, nowMs })
    }
    this.abortTierB()
    this.clearNotices()
  }

  private isEnvironmentQuietAndSafe(pulse: ProactivePulseView | undefined): boolean {
    if (this.disposed || this.panicSilent || this.isPanicSilent() || this.isSilent()) return false
    if (this.hasActiveCall() || !this.allRootsIdle()) return false
    const companion = this.readCompanionSnapshot()
    if (companion?.userSleeping === true) return false
    if (pulse !== undefined && pulse.enabled && pulse.paused) {
      return false
    }
    return true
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
    } catch {
      /* ignore optional persistence failures */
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
      silent: this.isSilent(),
      panicSilent: this.panicSilent || this.isPanicSilent(),
      hasActiveCall: this.hasActiveCall(),
      ...(proactivity === undefined ? {} : { proactivity }),
      minProactivity: 20,
      minGapMs: policy.minGapMs,
      maxDailyNotices: policy.healthyDailyCap,
      categoryCooldownMs: policy.kindCooldownMs,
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

  private emitTierABubble(
    kind: string,
    sessionId: SessionId | null,
    text: string,
    actions: readonly PetBubbleAction[],
    nowMs: number,
  ): boolean {
    const noticeId = `proactive-${kind}-${randomUUID()}`
    const imageName = pickProactiveMemeImage(kind)
    if (!this.pushNotice(sessionId, text, this.noticeTtlMs, {
      noticeId,
      actions,
      priority: 'interactive',
      actionHint: resolveProactiveActionHint(kind),
      ...(imageName === undefined ? {} : { imageName }),
    })) {
      return false
    }
    this.activeNotice = {
      noticeId,
      kind,
      emittedAt: nowMs,
      expiresAt: nowMs + this.noticeTtlMs,
      resolved: false,
      tentativeIgnored: false,
    }
    this.tierACountToday += 1
    this.emittedNoticesToday += 1
    this.lastAnyEmitAt = nowMs
    this.kindLastAt.set(kind, nowMs)
    this.resolveAttentionGate()?.recordAmbientEmitted(kind, nowMs)
    this.budget?.recordEmit(nowMs)
    return true
  }

  /**
   * Handle an incoming L0 `avenloDesktopPulse` transition and trigger Tier A/B reactions when appropriate.
   * @param pulse - Latest privacy-filtered desktop pulse snapshot.
   * @returns `true` if a Tier A bubble was immediately emitted.
   */
  onDesktopPulse(pulse: ProactivePulseView): boolean {
    if (this.disposed) return false
    if (!pulse.enabled) {
      return false
    }
    if (pulse.paused) {
      this.abortTierB()
      return false
    }

    const nowMs = this.now()
    this.settleExpiredNoticeIfIgnored(nowMs)
    const { crossedDay, dayKey } = this.refreshDay(nowMs)
    const settings = this.effectiveSettings()

    const afkReturnTtlMs = Number.isFinite(settings.policy.minGapMs)
      ? Math.min(10 * MINUTE_MS, Math.max(3 * MINUTE_MS, settings.policy.minGapMs + 2 * MINUTE_MS))
      : 3 * MINUTE_MS
    if (this.hadAfkGap && pulse.idleMs < 15_000) {
      if (this.afkReturnedAt === undefined) {
        this.afkReturnedAt = nowMs
      } else if (nowMs - this.afkReturnedAt > afkReturnTtlMs) {
        this.hadAfkGap = false
        this.afkReturnedAt = undefined
      }
    }

    if (settings.vibePreset === 'focus-silent' || !this.isEnvironmentQuietAndSafe(pulse)) {
      return false
    }

    const rootAgent = this.resolveRootAgent()
    const sessionId = rootAgent?.session.id ?? null
    const canTriggerTierB = rootAgent !== undefined || this.canUseFallbackLlm()
    const prevCategory = this.lastPulseCategory
    const prevContinuousMs = this.lastPulseContinuousMs
    this.lastPulseCategory = pulse.category
    this.lastPulseContinuousMs = pulse.continuousCategoryMs

    if (pulse.idleMs >= 10 * MINUTE_MS) {
      this.hadAfkGap = true
      this.afkReturnedAt = undefined
    }

    // Late-night continuous grind (`23:00` or `00:00–04:59` with `continuousCategoryMs >= 40m`)
    const hour = new Date(nowMs).getHours()
    const isLateNight = hour === 23 || (hour >= 0 && hour < 5)
    if (
      isLateNight
      && pulse.continuousCategoryMs >= LATE_NIGHT_GRIND_MS
      && pulse.idleMs < MINUTE_MS
    ) {
      if (hour >= 1 && hour < 5 && settings.enabled && canTriggerTierB && this.canEmitTierB('late-night-anger', nowMs, settings)) {
        void this.triggerTierB('late-night-anger', rootAgent, nowMs, settings)
        return false
      }
      if (
        this.inFlightTierB === undefined
        && this.tierACountToday < settings.policy.maxTierAPerDay
        && this.canEmitKind('late-night-grind', nowMs, settings.policy)
      ) {
        if (this.emitTierABubble(
          'late-night-grind',
          sessionId,
          `都这么晚还在连轴肝呀……${this.resolvedPetName()}盯你收个尾快去睡觉，明天脑子更清醒！`,
          quickChatPair('好啦好啦，把手上这点收个尾马上睡～', sessionId),
          nowMs,
        )) {
          return true
        }
      }
    }

    const digestSelection = pickDigestHook(this.readMemoryDigest(sessionId ?? undefined), this.surfacedDigestMap(nowMs), nowMs)

    // Contextual AI reactions for live desktop moments
    if (settings.enabled && canTriggerTierB) {
      if (this.hadAfkGap && pulse.idleMs < 15_000 && this.canEmitTierB('afk-welcome', nowMs, settings)) {
        this.hadAfkGap = false
        this.afkReturnedAt = undefined
        void this.triggerTierB('afk-welcome', rootAgent, nowMs, settings, digestSelection)
        return false
      }
      if (
        (prevCategory === 'coding' || prevCategory === 'terminal' || prevCategory === 'docs')
        && prevContinuousMs >= 20 * MINUTE_MS
        && pulse.category === 'video'
        && !shouldHoldOffForActiveTyping('focus-to-video', pulse)
        && this.canEmitTierB('focus-to-video', nowMs, settings)
      ) {
        void this.triggerTierB('focus-to-video', rootAgent, nowMs, settings, digestSelection)
        return false
      }
      if (
        (pulse.category === 'coding' || pulse.category === 'terminal')
        && pulse.ideTerminalPingPong5m >= 6
        && !shouldHoldOffForActiveTyping('ide-terminal-stuck', pulse)
        && this.canEmitTierB('ide-terminal-stuck', nowMs, settings)
      ) {
        void this.triggerTierB('ide-terminal-stuck', rootAgent, nowMs, settings, digestSelection)
        return false
      }
    }

    if (crossedDay && this.digestSurfacedDay !== dayKey) {
      void this.evaluateTick()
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
    if (settings.vibePreset === 'focus-silent' || !this.isEnvironmentQuietAndSafe(pulse)) {
      return false
    }

    const rootAgent = this.resolveRootAgent()
    const sessionId = rootAgent?.session.id ?? null
    const digest = this.readMemoryDigest(sessionId ?? undefined)
    const digestSelection = pickDigestHook(digest, this.surfacedDigestMap(nowMs), nowMs)
    const digestHook = digestSelection?.text

    const canTriggerTierB = rootAgent !== undefined || this.canUseFallbackLlm()

    // 1. Next-day / daily digest continuation
    if (digestSelection !== undefined && digestHook !== undefined && this.digestSurfacedDay !== dayKey) {
      if (canTriggerTierB && this.canEmitTierB('next-day-continuation', nowMs, settings)) {
        const outcome = await this.triggerTierB('next-day-continuation', rootAgent, nowMs, settings, digestSelection)
        if (outcome === 'emitted') {
          this.digestSurfacedDay = dayKey
          this.greetedFirstOpenDay = dayKey
          return true
        }
        if (outcome === 'aborted' || !this.canContinueTick(rootAgent)) {
          return false
        }
      }
      if (
        this.tierACountToday < settings.policy.maxTierAPerDay
        && this.canEmitKind('next-day-digest', nowMs, settings.policy)
      ) {
        if (this.emitTierABubble(
          'next-day-digest',
          sessionId,
          `对了，我还记着咱们上次聊到的「${digestHook}」呢，今天要接着推进吗？`,
          quickChatPair(`来，接着聊聊「${digestHook}」的下一步吧！`, sessionId),
          nowMs,
        )) {
          this.digestSurfacedDay = dayKey
          this.greetedFirstOpenDay = dayKey
          this.recordDigestSurfaced(digestSelection.id, nowMs)
          return true
        }
      }
    }

    // 2. Daily first-open Tier B light opener
    if (
      this.greetedFirstOpenDay !== dayKey
      && canTriggerTierB
      && this.canEmitTierB('daily-first-open', nowMs, settings)
    ) {
      const outcome = await this.triggerTierB('daily-first-open', rootAgent, nowMs, settings, digestSelection)
      if (outcome === 'emitted') {
        this.greetedFirstOpenDay = dayKey
        return true
      }
      if (outcome === 'aborted' || !this.canContinueTick(rootAgent)) {
        return false
      }
    }

    // 3. Late-night stay-up genuine anger (`01:00–04:59` or high companion anger)
    const hour = new Date(nowMs).getHours()
    const companion = this.readCompanionSnapshot()
    if (
      ((hour >= 1 && hour < 5) || (companion?.anger !== undefined && companion.anger >= 0.65))
      && (pulse === undefined || !pulse.enabled || pulse.idleMs < 90_000)
      && canTriggerTierB
      && this.canEmitTierB('late-night-anger', nowMs, settings)
    ) {
      const outcome = await this.triggerTierB('late-night-anger', rootAgent, nowMs, settings)
      if (outcome === 'emitted') return true
      if (outcome === 'aborted' || !this.canContinueTick(rootAgent)) return false
    }

    // 4. Neglected > 3h while user is present
    const lastNeglectedAt = this.kindLastAt.get('neglected-3h') ?? Number.NEGATIVE_INFINITY
    if (
      Math.max(0, nowMs - this.lastUserInteractionAt) >= NEGLECTED_THRESHOLD_MS
      && nowMs - lastNeglectedAt >= NEGLECTED_THRESHOLD_MS
      && (pulse === undefined || !pulse.enabled || pulse.idleMs < MINUTE_MS)
      && this.tierACountToday < settings.policy.maxTierAPerDay
      && this.canEmitKind('neglected-3h', nowMs, settings.policy)
    ) {
      if (this.emitTierABubble(
        'neglected-3h',
        sessionId,
        `忙了好一阵啦，${this.resolvedPetName()}在桌角冒个泡陪你喘口气，手头还顺利吗？`,
        quickChatPair('摸摸头，刚刚一直在忙手头的事～', sessionId),
        nowMs,
      )) {
        this.lastCheckinAt = nowMs
        this.refreshAmbientJitterGap(settings.vibePreset, settings.policy)
        return true
      }
    }

    // 5. Schedule activity transition natural sharing (respects hot-chat window & micro-pause)
    const ambient = this.readAmbientNow()
    const currentActivity = ambient?.activity?.trim()
    const prevAmbientActivity = this.lastAmbientActivity
    if (currentActivity !== undefined && currentActivity.length > 0) {
      const changedActivity = prevAmbientActivity !== undefined && prevAmbientActivity !== currentActivity
      this.lastAmbientActivity = currentActivity
      if (
        changedActivity
        && settings.enabled
        && canTriggerTierB
        && !isInHotChatWindow(nowMs, this.lastUserInteractionAt)
        && !shouldHoldOffForActiveTyping('schedule-shift', pulse)
        && (pulse === undefined || !pulse.enabled || pulse.idleMs < 2 * MINUTE_MS)
        && this.canEmitTierB('schedule-shift', nowMs, settings)
      ) {
        const outcome = await this.triggerTierB('schedule-shift', rootAgent, nowMs, settings, digestSelection)
        if (outcome === 'emitted') {
          this.lastCheckinAt = nowMs
          this.refreshAmbientJitterGap(settings.vibePreset, settings.policy)
          return true
        }
        if (outcome === 'aborted' || !this.canContinueTick(rootAgent)) {
          return false
        }
      }
    }

    // 6. Daytime gentle ambient check-in with +/-25% jitter, 90s hot-chat protection, & micro-pause hold-off
    const checkinThresholdMs = this.ensureAmbientJitterGap(settings.vibePreset, settings.policy)
    if (
      settings.enabled
      && !isInHotChatWindow(nowMs, this.lastUserInteractionAt)
      && !shouldHoldOffForActiveTyping('ambient-checkin', pulse)
      && Math.max(0, nowMs - this.lastCheckinAt) >= checkinThresholdMs
      && (pulse === undefined || !pulse.enabled || pulse.idleMs < 2 * MINUTE_MS)
    ) {
      if (canTriggerTierB && this.canEmitTierB('ambient-checkin', nowMs, settings)) {
        const outcome = await this.triggerTierB('ambient-checkin', rootAgent, nowMs, settings, digestSelection)
        if (outcome === 'emitted') {
          this.lastCheckinAt = nowMs
          this.refreshAmbientJitterGap(settings.vibePreset, settings.policy)
          return true
        }
        if (outcome === 'aborted' || !this.canContinueTick(rootAgent)) {
          return false
        }
      }
      if (
        this.tierACountToday < settings.policy.maxTierAPerDay
        && this.canEmitKind('ambient-checkin', nowMs, settings.policy)
      ) {
        const fallbackLines = getAmbientCheckinFallbackLines(this.voiceTier())
        const idx = (this.tierACountToday + this.tierBTurnsToday) % fallbackLines.length
        const line = fallbackLines[idx] ?? fallbackLines[0]
        if (this.emitTierABubble(
          'ambient-checkin',
          sessionId,
          line,
          quickChatPair(`嗨${this.resolvedPetName()}，刚好歇一会儿聊两句～`, sessionId),
          nowMs,
        )) {
          this.lastCheckinAt = nowMs
          this.refreshAmbientJitterGap(settings.vibePreset, settings.policy)
          return true
        }
      }
    }

    return false
  }

  private canUseFallbackLlm(): boolean {
    return this.ctx?.get('llm') !== undefined && readOptionalDefaultModel(this.ctx) !== undefined
  }

  private canContinueTick(agent: Agent | undefined): boolean {
    if (this.disposed) return false
    if (this.effectiveSettings().vibePreset === 'focus-silent') return false
    if (!this.isEnvironmentQuietAndSafe(this.readDesktopPulse())) return false
    return agent !== undefined ? isAgentIdle(agent) : this.allRootsIdle()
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
    moment: ProactiveMoment,
    agent: Agent | undefined,
    nowMs: number,
    settings: ReturnType<ProactiveEngine['effectiveSettings']>,
    digestSelection?: PickedDigestHook,
  ): Promise<'emitted' | 'skipped' | 'aborted'> {
    const digestHook = digestSelection?.text
    if (this.inFlightTierB !== undefined) return 'aborted'
    if (agent !== undefined ? agent.status !== 'idle' : !this.allRootsIdle()) return 'aborted'
    const ctrl = new AbortController()
    this.inFlightTierB = ctrl

    const companion = this.readCompanionSnapshot()
    const personaContext = this.readPersonaContext(agent?.session.id, nowMs)
    const ambient = this.readAmbientNow()
    const unifiedIntents = this.getUnifiedProspectiveIntents(agent?.session.id, nowMs)
    const nonDuplicateIntents = digestSelection === undefined
      ? unifiedIntents
      : unifiedIntents.filter(intent => (
        intent.id !== `mem:${digestSelection.id}`
        && !isNearDuplicateIntent(intent.text, digestSelection.text)
      ))
    const primaryIntent = nonDuplicateIntents[0] ?? unifiedIntents[0]
    const prospectiveIntentNote = nonDuplicateIntents.length > 0
      ? formatProspectiveIntentNote(nonDuplicateIntents, 2)
      : undefined
    const learningHighlights = moment === 'next-day-continuation' || moment === 'afk-welcome' || moment === 'ambient-checkin'
      ? this.safeReadLearningHighlights(agent?.session.id, nowMs)
      : []
    const petName = this.resolvedPetName()
    const recentOpener = this.recentTierBLines.at(-1)
    const promptByMoment = buildTierBPrompt({
      moment,
      petName,
      nowMs,
      lastUserInteractionAt: this.lastUserInteractionAt,
      ...(personaContext ? { personaContext } : {}),
      ...(companion?.moodLabel ? { moodLabel: companion.moodLabel } : {}),
      ...(ambient?.activity ? { ambientActivity: ambient.activity } : {}),
      ...(ambient?.summary ? { ambientSummary: ambient.summary } : {}),
      ...(digestHook ? { digestHook } : {}),
      ...(learningHighlights.length > 0 ? { learningHighlights } : {}),
      ...(prospectiveIntentNote ? { prospectiveIntentNote } : {}),
      ...(recentOpener ? { recentOpener } : {}),
    })

    let llmAttempts = 0
    const chargeTierBTokens = (outputText = ''): void => {
      if (llmAttempts <= 0) return
      const promptCost = estimateTokens(promptByMoment) * llmAttempts
      const spent = promptCost + estimateTokens(outputText)
      this.tierBTokensToday = settings.dailyMaxTokens > 0
        ? Math.min(settings.dailyMaxTokens, this.tierBTokensToday + spent)
        : (this.tierBTokensToday + spent)
      llmAttempts = 0
    }
    try {
      let rawText: string | undefined
      if (agent !== undefined) {
        llmAttempts += 1
        const ephemeral = await agent.tryGenerateEphemeral({
          prompt: promptByMoment,
          includeSystemContext: false,
          maxOutputTokens: TIER_B_MAX_TOKENS,
          preferLowReasoning: true,
          signal: ctrl.signal,
        })
        if (ephemeral.kind === 'text') {
          rawText = ephemeral.text
        } else if (this.ctx !== undefined && !isSignalAborted(ctrl.signal) && isAgentIdle(agent)) {
          const fallback = await this.generateFallbackTierB(agent, promptByMoment, ctrl.signal)
          llmAttempts += fallback.attempts
          rawText = fallback.text
        }
      } else if (this.ctx !== undefined && !isSignalAborted(ctrl.signal) && this.allRootsIdle()) {
        const fallback = await this.generateFallbackTierB(undefined, promptByMoment, ctrl.signal)
        llmAttempts += fallback.attempts
        rawText = fallback.text
      }
      if (isSignalAborted(ctrl.signal) || !this.canContinueTick(agent)) {
        chargeTierBTokens()
        return 'aborted'
      }
      const completedAt = Math.max(nowMs, this.now())
      this.refreshDay(completedAt)
      const completedDay = localDayKey(completedAt)
      if (rawText === undefined) {
        chargeTierBTokens()
        this.lastAnyEmitAt = completedAt
        this.kindLastAt.set(moment, completedAt)
        return 'skipped'
      }

      const trimmed = rawText.trim()
      chargeTierBTokens(trimmed)

      const recordSkipOrEmpty = (): void => {
        this.tierBTurnsToday += 1
        this.lastAnyEmitAt = completedAt
        this.kindLastAt.set(moment, completedAt)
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
        ...(digestHook === undefined ? {} : { digestHook }),
      })

      if (!this.canEmitKind(moment, completedAt, this.effectiveSettings().policy)) {
        return 'skipped'
      }

      // Strictly publish via silent bubble (`pushNotice` -> `silentNotice: true`, NEVER unsolicited TTS!)
      const imageName = pickProactiveMemeImage(moment)
      const noticeId = `proactive-tierb-${moment}-${randomUUID()}`
      const surfaced = this.pushNotice(
        agent?.session.id ?? null,
        line,
        this.noticeTtlMs,
        {
          noticeId,
          actions: quickChatPair(draft, agent?.session.id ?? null),
          priority: 'interactive',
          actionHint: resolveProactiveActionHint(moment, ambient?.activity),
          ...(imageName === undefined ? {} : { imageName }),
        },
      )
      if (!surfaced) {
        this.lastAnyEmitAt = completedAt
        this.kindLastAt.set(moment, completedAt)
        return 'skipped'
      }
      this.activeNotice = {
        noticeId,
        kind: moment,
        emittedAt: completedAt,
        expiresAt: completedAt + this.noticeTtlMs,
        ...(primaryIntent === undefined ? {} : { intentId: primaryIntent.id }),
        resolved: false,
        tentativeIgnored: false,
      }
      this.recentTierBLines.push(line)
      if (this.recentTierBLines.length > 5) this.recentTierBLines.shift()
      this.tierBTurnsToday += 1
      this.emittedNoticesToday += 1
      this.lastAnyEmitAt = completedAt
      this.kindLastAt.set(moment, completedAt)
      if (digestSelection !== undefined) {
        this.recordDigestSurfaced(digestSelection.id, completedAt)
      }
      this.resolveAttentionGate()?.recordAmbientEmitted(moment, this.lastAnyEmitAt)
      this.budget?.recordEmit(this.lastAnyEmitAt)
      this.onSyncPetAction?.()
      return 'emitted'
    } catch {
      chargeTierBTokens()
      if (isSignalAborted(ctrl.signal) || !this.canContinueTick(agent)) {
        return 'aborted'
      }
      const failedAt = this.now()
      this.lastAnyEmitAt = failedAt
      this.kindLastAt.set(moment, failedAt)
      return 'skipped'
    } finally {
      if (this.inFlightTierB === ctrl) {
        this.inFlightTierB = undefined
      }
    }
  }

  private async generateFallbackTierB(
    agent: Agent | undefined,
    prompt: string,
    signal: AbortSignal,
  ): Promise<{ readonly text: string | undefined; readonly attempts: number }> {
    const llm = this.ctx?.get('llm')
    if (llm === undefined) return { text: undefined, attempts: 0 }
    const headerConfig = agent?.session.requestHeader()?.config
    const defaultSel = readOptionalDefaultModel(this.ctx)
    const provider = headerConfig?.provider
      ?? (agent?.options.provider?.trim() ? agent.options.provider : undefined)
      ?? defaultSel?.provider
    const model = headerConfig?.model
      ?? (agent?.options.model?.trim() ? agent.options.model : undefined)
      ?? defaultSel?.model
    if (!provider || !model) return { text: undefined, attempts: 0 }
    const stillIdle = (): boolean => (agent !== undefined ? isAgentIdle(agent) : this.allRootsIdle())
    const budgets = [TIER_B_MAX_TOKENS, TIER_B_RETRY_TOKENS] as const
    let attempts = 0
    for (const [attempt, budget] of budgets.entries()) {
      const prepared = await llm.prepareCall({ provider, model, maxTokens: budget }, signal, pickLowReasoningEffort)
      if (signal.aborted || !stillIdle()) {
        return { text: undefined, attempts }
      }
      attempts += 1
      let deltaText = ''
      let endedText = ''
      let finishedStop = false
      let hitMaxTokens = false
      const request = {
        ...prepared.config,
        system: `你是陪伴用户的桌宠${this.resolvedPetName()}，一切以用户真实体验为准；搭子自身的模拟日程仅是虚拟背景，绝不与用户正在做的事或双方真实共同经历混淆，不编造未发生的共同活动。只回复 1-2 句适合直接朗读的自然纯口语（不超过 50 字，禁写括号动作描写、颜文字或 Markdown）；不适合打扰时只回复 [SKIP]。严禁调用工具。`,
        messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: prompt }] }],
        signal,
      }
      const chunkStream = prepared.streamEphemeral !== undefined
        ? prepared.streamEphemeral(request)
        : prepared.stream(request)
      for await (const chunk of chunkStream) {
        if (isSignalAborted(signal) || !stillIdle()) return { text: undefined, attempts }
        if (chunk.type === 'text-delta') deltaText += chunk.text
        else if (chunk.type === 'block-end' && chunk.block.type === 'text') endedText += chunk.block.text
        else if (chunk.type === 'finish') {
          finishedStop = chunk.reason.kind === 'stop' || chunk.reason.kind === 'max-tokens'
          hitMaxTokens = chunk.reason.kind === 'max-tokens'
        }
      }
      const text = (deltaText.trim().length > 0 ? deltaText : endedText).trim()
      if (hitMaxTokens && text.length === 0 && attempt + 1 < budgets.length) continue
      return { text: finishedStop && text.length > 0 ? text : undefined, attempts }
    }
    return { text: undefined, attempts }
  }

  /** Stop periodic timers and abort any in-flight Tier B request cleanly. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.abortTierB()
    if (this.pollTimer !== undefined) {
      clearInterval(this.pollTimer)
      this.pollTimer = undefined
    }
  }
}

export { HOUR_MS, MINUTE_MS, NEGLECTED_THRESHOLD_MS, VIBE_POLICIES } from './proactive-timing.ts'
export type { ProactiveLearningHighlight, ProactiveMoment } from './proactive-prompts.ts'
export type { ProactiveFeedbackOutcome } from './inner-state-notices.ts'
export {
  buildUnifiedProspectiveIntents,
  formatProspectiveIntentNote,
  type ProspectiveIntentInput,
  type ProspectiveIntentItem,
  type ProspectiveIntentSource,
  type ProspectiveTriggerCue,
} from './prospective-intents.ts'
