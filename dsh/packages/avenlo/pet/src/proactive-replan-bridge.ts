/**
 * ProactiveEngine helper bridge handling meme selection, deferred candidate queueing under
 * deep flow / active typing, and replanned queue dispatch into `ProactiveEngine`.
 */
import type { PetBubbleAction } from './desktop.ts'
import {
  buildAmbientContextFingerprint,
  buildLiveAmbientContext,
  dispatchReplannedAmbientQueue,
  enqueueDeferredAmbient,
  isDeepFlowPulse,
  parseQueuedBubbleMetadata,
  type AmbientAttentionGate,
  type AmbientCandidate,
  type AmbientPulseContextSlice,
} from './ambient-replan-dispatcher.ts'
import { MEME_DESCRIPTIONS } from './meme-descriptions.ts'
import { pickDefined } from './shared.ts'
import type { PetNoticeActionHint } from './types.ts'
import type { ProactiveFeedbackOutcome } from './inner-state-notices.ts'

export interface StoredLocalCalibration {
  cooldownMultiplier: number
  consecutiveNegative: number
  positiveStreak: number
  replied: number
  dismissed: number
  ignored: number
  silencedAfter: number
  lastFeedbackAt?: number
}

const MIN_FEEDBACK_MULTIPLIER = 0.65
const MAX_FEEDBACK_MULTIPLIER = 4.0

export function roundFeedbackMultiplier(value: number): number {
  const clamped = Math.max(MIN_FEEDBACK_MULTIPLIER, Math.min(MAX_FEEDBACK_MULTIPLIER, value))
  return Math.round(clamped * 1000) / 1000
}

export const FEEDBACK_OUTCOME_RULES: Readonly<Record<ProactiveFeedbackOutcome, {
  readonly counter: 'replied' | 'dismissed' | 'ignored' | 'silencedAfter'
  readonly negDelta: number
  readonly factor: number
  readonly resetNeg?: boolean
}>> = {
  replied: { counter: 'replied', negDelta: 0, factor: 0.85, resetNeg: true },
  dismissed: { counter: 'dismissed', negDelta: 1, factor: 1.5 },
  ignored: { counter: 'ignored', negDelta: 1, factor: 1.2 },
  silenced_after: { counter: 'silencedAfter', negDelta: 2, factor: 2.0 },
}

export function emptyCalibration(): StoredLocalCalibration {
  return { cooldownMultiplier: 1, consecutiveNegative: 0, positiveStreak: 0, replied: 0, dismissed: 0, ignored: 0, silencedAfter: 0 }
}

export function estimateProactiveTokens(text: string, tierBMaxTokens = 512): number {
  const chars = Array.from(text).length
  return Math.max(16, Math.min(tierBMaxTokens + 64, Math.ceil(chars * 0.85) + 48))
}

export function inferProactiveKindFromNoticeId(noticeId: string | undefined): string | undefined {
  const clean = noticeId?.trim()
  if (!clean || !clean.startsWith('proactive-')) return undefined
  const withoutPrefix = clean.startsWith('proactive-tierb-')
    ? clean.slice('proactive-tierb-'.length)
    : clean.slice('proactive-'.length)
  const withoutUuid = withoutPrefix.replace(/-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, '')
  return withoutUuid.length > 0 && withoutUuid !== withoutPrefix ? withoutUuid : undefined
}

const PROACTIVE_MEME_BY_KIND: Readonly<Record<string, string>> = {
  'late-night-grind': '压力一只大肥鱼',
  'late-night-anger': '压力一只大肥鱼',
  'neglected-3h': '吃白饭的大肥鱼',
  'ide-stuck': '黎曼猜想没证明喵',
  'video-tease': '就一碗',
  'video-after-work': '就一碗',
  'idle-rest': '就一碗',
  'first-open': 'Ciallo',
  'welcome-back': 'Ciallo',
  'next-day-digest': 'Ciallo',
  'ambient-checkin': 'Ciallo',
}

/** Pick a valid meme asset name associated with a proactive notice kind. */
export function pickProactiveMemeImage(kind: string): string | undefined {
  const candidate = PROACTIVE_MEME_BY_KIND[kind] ?? '可爱'
  return Object.hasOwn(MEME_DESCRIPTIONS, candidate) ? candidate : undefined
}

/** Enqueue a boundary-gated proactive companion candidate into `AttentionGate` during active focus/typing. */
export function enqueueProactiveDeferredCandidate(params: {
  readonly gate: AmbientAttentionGate | undefined
  readonly kind: string
  readonly sessionId: string | null
  readonly text: string
  readonly actions: readonly PetBubbleAction[]
  readonly actionHint: PetNoticeActionHint
  readonly imageName?: string | undefined
  readonly noticeTtlMs: number
  readonly queueTtlMs: number
  readonly pulse: AmbientPulseContextSlice | undefined
  readonly nowMs: number
}): AmbientCandidate | undefined {
  const { gate, kind, sessionId, text, actions, actionHint, imageName, noticeTtlMs, queueTtlMs, pulse, nowMs } = params
  if (gate?.enqueueAmbient === undefined) return undefined
  const contextFingerprint = buildAmbientContextFingerprint(pulse, sessionId)
  const payload: Record<string, unknown> = {
    source: 'proactive',
    kind,
    actions,
    actionHint,
    ttlMs: noticeTtlMs,
    ...pickDefined({ imageName }),
  }
  return enqueueDeferredAmbient(gate, {
    category: kind,
    dedupeKey: `proactive:${kind}`,
    sessionId,
    text,
    ttlMs: queueTtlMs,
    createdAt: nowMs,
    requireWorkflowBoundary: true,
    presentationMode: isDeepFlowPulse(pulse) ? 'peripheral-glow' : 'bubble',
    ...pickDefined({ contextFingerprint }),
    payload,
  })
}

/** Input descriptor for dispatching replanned proactive/untagged ambient candidates. */
export interface RunProactiveReplannerInput {
  readonly gate: AmbientAttentionGate | undefined
  readonly pulse: AmbientPulseContextSlice | undefined
  readonly defaultSessionId: string | null
  readonly allRootsIdle: boolean
  readonly atWorkflowBoundary: boolean
  readonly nowMs: number
  readonly recentlyDispatchedKeys: Map<string, number>
  readonly defaultNoticeTtlMs: number
  readonly policy: { readonly minGapMs: number; readonly healthyDailyCap: number; readonly kindCooldownMs: number }
  readonly proactivity: number | undefined
  readonly isSilent: boolean
  readonly isPanicSilent: boolean
  readonly hasActiveCall: boolean
  readonly isDisposed: boolean
  readonly isPaused: boolean
  readonly isFocusSilent: boolean
  readonly canEmitKind: (kind: string, nowMs: number) => boolean
  readonly pushNotice: (
    sessionId: string | null,
    text: string,
    ttlMs: number,
    options: {
      noticeId?: string
      actions?: readonly PetBubbleAction[]
      priority?: 'normal' | 'interactive'
      actionHint?: PetNoticeActionHint
      imageName?: string
    },
  ) => boolean
  readonly recordEmitted: (noticeId: string, kind: string, nowMs: number) => void
  readonly resolveActionHint: (kind: string) => PetNoticeActionHint
}

/** Replan proactive/shared candidates in `AttentionGate` at ticks or boundaries and genuinely dispatch cleared items. */
export function runProactiveAmbientReplan(input: RunProactiveReplannerInput): number {
  const { gate, nowMs, policy } = input
  if (input.isDisposed || input.isFocusSilent || input.isSilent || input.isPanicSilent || input.hasActiveCall || input.isPaused) {
    return 0
  }
  if (!input.allRootsIdle || gate?.replanAmbient === undefined) return 0
  const outcome = dispatchReplannedAmbientQueue({
    gate,
    liveContext: buildLiveAmbientContext({
      pulse: input.pulse,
      sessionId: input.defaultSessionId,
      allRootsIdle: input.allRootsIdle,
      atWorkflowBoundary: input.atWorkflowBoundary,
      nowMs,
    }),
    nowMs,
    recentlyDispatchedKeys: input.recentlyDispatchedKeys,
    acceptCandidate: (candidate) => {
      const source = parseQueuedBubbleMetadata(candidate).source
      return source === 'proactive' || source === undefined
    },
    shouldDropBlocked: () => input.isDisposed || input.isFocusSilent || input.isSilent || input.isPanicSilent || input.hasActiveCall,
    emitOptionsForCandidate: () => ({
      silent: input.isSilent,
      panicSilent: input.isPanicSilent,
      hasActiveCall: input.hasActiveCall,
      ...pickDefined({ proactivity: input.proactivity }),
      minProactivity: 20,
      minGapMs: policy.minGapMs,
      maxDailyNotices: policy.healthyDailyCap,
      categoryCooldownMs: policy.kindCooldownMs,
    }),
    canEmitCandidate: candidate => input.canEmitKind(candidate.category, nowMs),
    emitCandidate: (candidate, resolvedMode, isGlow) => {
      const meta = parseQueuedBubbleMetadata(candidate)
      const kind = meta.kind ?? candidate.category
      const noticeId = `proactive-${kind}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
      const targetSid = candidate.sessionId ?? input.defaultSessionId
      const imageName = meta.imageName ?? pickProactiveMemeImage(kind)
      const ok = input.pushNotice(targetSid, candidate.text, meta.ttlMs ?? input.defaultNoticeTtlMs, {
        noticeId,
        priority: resolvedMode === 'peripheral-glow' || isGlow ? 'normal' : (meta.priority ?? 'interactive'),
        actionHint: meta.actionHint ?? input.resolveActionHint(kind),
        ...pickDefined({ actions: meta.actions, imageName }),
      })
      if (!ok) return false
      input.recordEmitted(noticeId, kind, nowMs)
      return true
    },
  })
  return outcome.delivered
}
