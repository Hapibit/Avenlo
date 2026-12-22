import type { AttentionFocusState, InboundQqMessage, QqGroupId } from './types.ts'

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

/** Zero-LLM local relevance filter gating ambient group chime-ins (12 min cooldown, 8/day cap, `>= 0.65` score).
 * @param input - Coalesced group messages, interest keywords, focus state, and rate counters.
 * @returns Chime-in decision, relevance score, and reason.
 */
export function evaluateAmbientGroupChimeIn(input: {
  messages: readonly InboundQqMessage[]
  interestKeywords: readonly string[]
  focusState: AttentionFocusState
  msSinceLastGroupReply: number
  dailyAmbientRepliesUsed: number
}): { shouldReply: boolean; score: number; reason: string } {
  if (input.messages.some(m => m.isMentionBot || m.isReplyToBot)) {
    return { shouldReply: true, score: 1, reason: 'explicit_mention_or_reply' }
  }
  if (input.focusState === 'L0_CODING_FLOW' || input.focusState === 'DND_OR_CALL') {
    return { shouldReply: false, score: 0, reason: 'suppressed_by_focus_state' }
  }
  if (input.dailyAmbientRepliesUsed >= 8) return { shouldReply: false, score: 0, reason: 'daily_ambient_cap_8_reached' }
  if (input.msSinceLastGroupReply < 720_000) return { shouldReply: false, score: 0, reason: 'ambient_12min_cooldown' }
  const combined = input.messages.map(m => m.text.toLowerCase()).join('\n')
  const hits = input.interestKeywords.map(k => k.trim().toLowerCase()).filter(k => k !== '' && combined.includes(k)).length
  const bonus = /[?？]|(?:怎么|啥|为什么|有人知道|觉得呢)/u.test(combined) ? 0.3 : 0
  const score = Math.min(1, hits * 0.4 + bonus)
  return score >= 0.65
    ? { shouldReply: true, score, reason: 'topic_relevance_passed' }
    : { shouldReply: false, score, reason: 'below_0.65_relevance_threshold' }
}
