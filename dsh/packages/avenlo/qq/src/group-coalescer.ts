import type { AttentionFocusState, InboundQqMessage, QqGroupId } from './types.ts'

const DEFAULT_AMBIENT_COOLDOWN_MS = 720_000
const DEFAULT_AMBIENT_DAILY_CAP = 8
const DEFAULT_MIN_AMBIENT_SCORE = 0.65
const CONVERSATIONAL_CUE_RE = /[?？]|(?:怎么|啥|为什么|有人知道|觉得呢|推荐|救命|离谱|太难了|怎么办|有办法)/u
const ORGANIC_TENSION_FLOOR_MS = 30 * 60_000
const ORGANIC_TENSION_FULL_MS = 180 * 60_000
const MAX_TRACKED_GROUPS = 256

/** `3.5s` quiet-pause / `8.0s` max-wait group batch coalescer with `@bot` fast-path flush. */
export class GroupBatchCoalescer {
  readonly #minQuietMs: number
  readonly #maxWaitMs: number
  readonly #batches = new Map<QqGroupId, { firstAtMs: number; lastAtMs: number; items: InboundQqMessage[] }>()

  /** Create a group message batch coalescer.
   * @param opts - Optional quiet-window and maximum-wait overrides.
   */
  constructor(opts?: { minQuietMs?: number | undefined; maxWaitMs?: number | undefined }) {
    this.#minQuietMs = opts?.minQuietMs ?? 3_500
    this.#maxWaitMs = opts?.maxWaitMs ?? 8_000
  }

  /** Push an inbound message and flush immediately on DM, `@bot`/reply-to-bot, or `8.0s` max wait.
   * @param msg - Normalized inbound QQ message.
   * @returns Ready batch (or `null` while coalescing) and flush reason.
   */
  push(msg: InboundQqMessage): { ready: readonly InboundQqMessage[] | null; reason: string } {
    if (!msg.groupId) return { ready: [msg], reason: 'direct_message' }
    const cur = this.#batches.get(msg.groupId)
    if (!cur) {
      if (msg.isMentionBot || msg.isReplyToBot) return { ready: [msg], reason: 'direct_mention_fast_path' }
      if (this.#batches.size >= MAX_TRACKED_GROUPS) {
        const oldest = this.#batches.keys().next()
        if (!oldest.done) this.#batches.delete(oldest.value)
      }
      this.#batches.set(msg.groupId, { firstAtMs: msg.receivedAtMs, lastAtMs: msg.receivedAtMs, items: [msg] })
      return { ready: null, reason: 'coalescing' }
    }
    cur.items.push(msg)
    cur.lastAtMs = msg.receivedAtMs
    if (msg.isMentionBot || msg.isReplyToBot) {
      this.#batches.delete(msg.groupId)
      return { ready: cur.items, reason: 'direct_mention_fast_path' }
    }
    if (msg.receivedAtMs - cur.firstAtMs >= this.#maxWaitMs) {
      this.#batches.delete(msg.groupId)
      return { ready: cur.items, reason: 'max_wait_8s' }
    }
    return { ready: null, reason: 'coalescing' }
  }

  /** Compute remaining milliseconds until a buffered group batch reaches either `minQuietMs` or `maxWaitMs`.
   * @param groupId - Target QQ group id.
   * @param nowMs - Current timestamp in milliseconds.
   * @returns Remaining delay in milliseconds, or `null` when no batch is buffered.
   */
  nextDueDelayMs(groupId: QqGroupId, nowMs: number): number | null {
    const cur = this.#batches.get(groupId)
    if (!cur) return null
    return Math.max(0, Math.min(this.#minQuietMs - (nowMs - cur.lastAtMs), this.#maxWaitMs - (nowMs - cur.firstAtMs)))
  }

  /** Flush a buffered group batch once the `3.5s` quiet window or `8.0s` ceiling has elapsed.
   * @param groupId - Target QQ group id.
   * @param nowMs - Current timestamp in milliseconds.
   * @returns Ready batch (or `null` if still coalescing) and flush reason.
   */
  pollDue(groupId: QqGroupId, nowMs: number): { ready: readonly InboundQqMessage[] | null; reason: string } {
    const cur = this.#batches.get(groupId)
    if (!cur) return { ready: null, reason: 'empty' }
    if (nowMs - cur.lastAtMs >= this.#minQuietMs) {
      this.#batches.delete(groupId)
      return { ready: cur.items, reason: 'quiet_pause_3.5s' }
    }
    if (nowMs - cur.firstAtMs >= this.#maxWaitMs) {
      this.#batches.delete(groupId)
      return { ready: cur.items, reason: 'max_wait_8s' }
    }
    return { ready: null, reason: 'coalescing' }
  }
}

/** Compute smooth organic chime-in tension `[0..1]` from elapsed silence in a group (inspired by `organic.mjs`).
 * @param msSinceLastGroupReply - Milliseconds elapsed since the bot last spoke in this group.
 * @returns Normalized organic tension in `[0, 1]`.
 */
export function computeGroupOrganicTension(msSinceLastGroupReply: number): number {
  if (!Number.isFinite(msSinceLastGroupReply) || msSinceLastGroupReply <= ORGANIC_TENSION_FLOOR_MS) return 0
  if (msSinceLastGroupReply >= ORGANIC_TENSION_FULL_MS) return 1
  return (msSinceLastGroupReply - ORGANIC_TENSION_FLOOR_MS) / (ORGANIC_TENSION_FULL_MS - ORGANIC_TENSION_FLOOR_MS)
}

function normalizeForSimilarity(text: string): string {
  return text.normalize('NFKC').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase()
}

function charBigramsFromNormalized(norm: string): Set<string> {
  const out = new Set<string>()
  for (let i = 0; i < norm.length - 1; i += 1) out.add(norm.slice(i, i + 2))
  if (out.size === 0 && norm.length > 0) out.add(norm)
  return out
}

function jaccardFromBigrams(setA: ReadonlySet<string>, setB: ReadonlySet<string>): number {
  const [small, large] = setA.size <= setB.size ? [setA, setB] : [setB, setA]
  let overlap = 0
  for (const gram of small) {
    if (large.has(gram)) overlap += 1
  }
  const union = setA.size + setB.size - overlap
  return union > 0 ? overlap / union : 0
}

/** Compute character 2-gram Jaccard similarity `[0..1]` to guard against robotic duplicate replies.
 * @param a - Candidate reply text.
 * @param b - Prior reply text.
 * @returns Jaccard similarity in `[0, 1]`.
 */
export function replyTextSimilarity(a: string, b: string): number {
  const x = normalizeForSimilarity(a)
  const y = normalizeForSimilarity(b)
  if (!x || !y) return 0
  if (x === y) return 1
  return jaccardFromBigrams(charBigramsFromNormalized(x), charBigramsFromNormalized(y))
}

/** Check whether a candidate group reply is near-identical to any recent assistant reply in that group.
 * @param candidate - Newly generated reply text.
 * @param recentReplies - Recent assistant reply strings in the same group.
 * @param threshold - Similarity threshold above which the reply is treated as repetitive (default `0.72`).
 * @returns `true` when `candidate` repeats a recent reply too closely.
 */
export function isNearDuplicateGroupReply(
  candidate: string,
  recentReplies: readonly string[],
  threshold = 0.72,
): boolean {
  const norm = normalizeForSimilarity(candidate)
  if (norm.length < 6) return false
  let candidateBigrams: Set<string> | null = null
  const limit = Math.min(recentReplies.length, 6)
  for (let i = 0; i < limit; i += 1) {
    const prev = recentReplies[i]
    if (prev === undefined) continue
    const prevNorm = normalizeForSimilarity(prev)
    if (prevNorm.length < 6) continue
    const sim = norm === prevNorm
      ? 1
      : jaccardFromBigrams(
        (candidateBigrams ??= charBigramsFromNormalized(norm)),
        charBigramsFromNormalized(prevNorm),
      )
    if (sim >= threshold) return true
    if (norm.slice(0, 8) === prevNorm.slice(0, 8) && sim >= 0.45) return true
  }
  return false
}

/**
 * Organic zero-LLM relevance filter gating ambient group chime-ins with strict anti-spam safety caps.
 * Combines explicit mentions/name-calls, configured interests, dynamic recent group topic hints,
 * conversational invitation cues, multi-speaker momentum, and smooth organic tension buildup.
 * @param input - Coalesced group messages, interest/topic hints, focus state, and rate counters.
 * @returns Chime-in decision, relevance score, and reason.
 */
export function evaluateAmbientGroupChimeIn(input: {
  messages: readonly InboundQqMessage[]
  interestKeywords: readonly string[]
  focusState: AttentionFocusState
  msSinceLastGroupReply: number
  dailyAmbientRepliesUsed: number
  botNames?: readonly string[] | undefined
  recentTopicHints?: readonly string[] | undefined
  organicTension?: number | undefined
  cooldownMs?: number | undefined
  dailyCap?: number | undefined
  minScore?: number | undefined
}): { shouldReply: boolean; score: number; reason: string } {
  if (input.messages.some(m => m.isMentionBot || m.isReplyToBot)) {
    return { shouldReply: true, score: 1, reason: 'explicit_mention_or_reply' }
  }
  if (input.focusState === 'L0_CODING_FLOW' || input.focusState === 'DND_OR_CALL') {
    return { shouldReply: false, score: 0, reason: 'suppressed_by_focus_state' }
  }
  const dailyCap = Math.max(1, Math.trunc(input.dailyCap ?? DEFAULT_AMBIENT_DAILY_CAP))
  const cooldownMs = Math.max(0, Math.trunc(input.cooldownMs ?? DEFAULT_AMBIENT_COOLDOWN_MS))
  if (input.dailyAmbientRepliesUsed >= dailyCap) {
    return { shouldReply: false, score: 0, reason: 'daily_ambient_cap_8_reached' }
  }
  if (input.msSinceLastGroupReply < cooldownMs) {
    return { shouldReply: false, score: 0, reason: 'ambient_12min_cooldown' }
  }

  const combined = input.messages.map(m => m.text.normalize('NFKC').toLowerCase()).join('\n')
  const calledByName = (input.botNames ?? []).some((rawName) => {
    const clean = rawName.trim().toLowerCase()
    return clean.length >= 2 && combined.includes(clean)
  })
  if (calledByName) {
    return { shouldReply: true, score: 0.95, reason: 'called_by_name' }
  }

  const interestHits = input.interestKeywords
    .map(k => k.trim().toLowerCase())
    .filter(k => k !== '' && combined.includes(k)).length
  const topicHits = (input.recentTopicHints ?? [])
    .map(k => k.trim().toLowerCase())
    .filter(k => k.length >= 2 && combined.includes(k)).length
  const conversationalBonus = CONVERSATIONAL_CUE_RE.test(combined) ? 0.3 : 0
  const distinctSpeakers = new Set(input.messages.map(m => m.senderId)).size
  const banterBonus = distinctSpeakers >= 2 || input.messages.length >= 3 ? 0.15 : 0
  const rawTension = input.organicTension ?? computeGroupOrganicTension(input.msSinceLastGroupReply)
  const tensionBonus = Math.max(0, Math.min(1, Number.isFinite(rawTension) ? rawTension : 0)) * 0.2
  const topicScore = Math.min(0.45, topicHits * 0.25)
  const interestScore = interestHits * 0.4
  const hasConversationalAnchor = interestHits > 0 || topicHits > 0 || conversationalBonus > 0
  const score = Math.min(
    1,
    interestScore + topicScore + conversationalBonus + banterBonus + (hasConversationalAnchor ? tensionBonus : 0),
  )
  const threshold = input.minScore ?? DEFAULT_MIN_AMBIENT_SCORE
  return score >= threshold
    ? { shouldReply: true, score, reason: topicHits > 0 && interestHits === 0 ? 'organic_topic_continuity' : 'topic_relevance_passed' }
    : { shouldReply: false, score, reason: 'below_0.65_relevance_threshold' }
}
