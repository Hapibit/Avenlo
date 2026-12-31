/**
 * Gentle desktop-pet study micro-review nudge builder and arbiter-backed dispatcher.
 * Honors P5 opt-out (`enabled === false`), scrubs credentials before rendering any bubble,
 * derives deterministic per-day `eventKey` leases, and routes through `PetProactiveDeliveryBridge`
 * so `avenloAttentionArbiter` automatically enforces L0 flow, DND, voice-call, and AFK-to-QQ shields.
 */
import {
  sanitizeStudyEventId,
  scrubStudyOutboundText,
  sliceUtf16Safe,
  utcDay,
} from '@deepseek-ai/dsh-avenlo-contracts'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  PetProactiveDeliveryBridge,
  PetProactiveDeliveryOutcome,
} from './proactive-delivery-bridge.ts'
import { collapseWhitespace, pickDefined } from './shared.ts'

const STUDY_NUDGE_MAX_CHARS = 80
const STUDY_NUDGE_TTL_MS = 14_000
const STUDY_NUDGE_PREFIX = '有空顺手复测一下「'
const STUDY_NUDGE_SUFFIX = '」吗？30 秒就能巩固住~'
const FALLBACK_STUDY_NUDGE_TEXT = '有空顺手复测一下最近的知识点吗？30 秒就能巩固住~'
const MAX_TOPIC_CHARS = STUDY_NUDGE_MAX_CHARS - STUDY_NUDGE_PREFIX.length - STUDY_NUDGE_SUFFIX.length

/** Due study concept candidate eligible for a gentle desktop-pet micro-review bubble. */
export interface StudyNudgeCandidate {
  readonly id: string
  readonly topic: string
  readonly urgency: number
  readonly errorTag?: string | undefined
}

/** Deterministic bubble text and daily deduplication lease decision for a study micro-review. */
export interface StudyNudgeDecision {
  readonly eventKey: string
  readonly category: 'study-review'
  readonly text: string
  readonly ttlMs: number
  readonly urgency: number
}

/** Dispatch parameters for {@link dispatchStudyReviewNudge}. */
export interface StudyNudgeDispatchInput {
  readonly candidate: StudyNudgeCandidate
  readonly sessionId: SessionId | null
  readonly hasActiveVoiceCall?: boolean | undefined
  readonly afkDurationMs?: number | undefined
  readonly enabled?: boolean | undefined
  readonly nowMs?: number | undefined
}

function scrubBubbleTopic(rawTopic: string): string {
  const scrubbed = collapseWhitespace(
    scrubStudyOutboundText(rawTopic.normalize('NFKC'), Math.max(MAX_TOPIC_CHARS * 4, 256))
      .replaceAll('[REDACTED]', ' ')
      .replace(/[「」{}[\]]+/gu, ' '),
  )
  if (!scrubbed) return ''
  if (scrubbed.length <= MAX_TOPIC_CHARS) return scrubbed
  return `${sliceUtf16Safe(scrubbed, Math.max(1, MAX_TOPIC_CHARS - 1)).trimEnd()}…`
}

/**
 * Construct a gentle, non-pushy 1-line Chinese desktop-pet study micro-review bubble (`<= 80` chars)
 * with a deterministic per-day deduplication key (`study-review:<day>:<id>`).
 * @param candidate - Due study review item metadata.
 * @param nowMs - Optional epoch timestamp in milliseconds (defaults to `Date.now()`).
 * @returns Normalized {@link StudyNudgeDecision}.
 */
export function buildStudyReviewNudge(
  candidate: StudyNudgeCandidate,
  nowMs: number = Date.now(),
): StudyNudgeDecision {
  const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now()
  const day = utcDay(effectiveNowMs)
  const eventId = sanitizeStudyEventId(candidate.id, 64) || 'unknown'
  const eventKey = `study-review:${day}:${eventId}`
  const cleanTopic = scrubBubbleTopic(candidate.topic)
  const rawText = cleanTopic.length > 0
    ? `${STUDY_NUDGE_PREFIX}${cleanTopic}${STUDY_NUDGE_SUFFIX}`
    : FALLBACK_STUDY_NUDGE_TEXT
  const text = rawText.length <= STUDY_NUDGE_MAX_CHARS
    ? rawText
    : sliceUtf16Safe(rawText, STUDY_NUDGE_MAX_CHARS)
  const urgency = Number.isFinite(candidate.urgency) ? Math.max(0, candidate.urgency) : 0

  return {
    eventKey,
    category: 'study-review',
    text,
    ttlMs: STUDY_NUDGE_TTL_MS,
    urgency,
  }
}

/**
 * Dispatch a study micro-review bubble through {@link PetProactiveDeliveryBridge}.
 * Immediately suppresses when `enabled === false` (P5 user opt-out), guards active voice calls
 * even without a mounted arbiter, and delegates full L0 flow/DND/AFK/dedup arbitration to `bridge.deliver`.
 * @param bridge - Pet cross-device proactive delivery bridge.
 * @param input - Candidate, target session, voice-call/AFK signals, and opt-out flag.
 * @returns Normalized cross-device proactive delivery outcome.
 */
export async function dispatchStudyReviewNudge(
  bridge: PetProactiveDeliveryBridge,
  input: StudyNudgeDispatchInput,
): Promise<PetProactiveDeliveryOutcome> {
  const decision = buildStudyReviewNudge(input.candidate, input.nowMs)
  if (input.enabled === false) {
    return {
      delivered: false,
      surface: 'suppressed',
      eventKey: decision.eventKey,
      viaArbiter: false,
      reason: 'study_nudge_disabled',
    }
  }
  if (input.hasActiveVoiceCall === true && !bridge.hasMountedArbiter()) {
    return {
      delivered: false,
      surface: 'suppressed',
      eventKey: decision.eventKey,
      viaArbiter: false,
      reason: 'active_voice_call',
    }
  }
  return bridge.deliver({
    source: 'proactive-engine',
    category: decision.category,
    sessionId: input.sessionId,
    text: decision.text,
    ttlMs: decision.ttlMs,
    eventKey: decision.eventKey,
    ...pickDefined({
      nowMs: input.nowMs,
      afkDurationMs: input.afkDurationMs,
      hasActiveVoiceCall: input.hasActiveVoiceCall,
    }),
  })
}
