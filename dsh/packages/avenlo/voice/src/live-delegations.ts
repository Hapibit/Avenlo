import type { MessageId } from '@deepseek-ai/dsh-llm'

type Entry = {
  liveId: string
  messageId: MessageId
  turn?: number
  replies: string[]
  lastReply: number
}

/** Correlates inbox claims with replies, not with the latest question's wording. */
export class LiveDelegations {
  private readonly entries = new Map<string, Entry>()
  private readonly byMessageId = new Map<MessageId, Entry>()
  private readonly seenReplies = new Map<number, Set<number>>()
  private replyNumber = 0

  get active(): boolean { return this.entries.size > 0 }

  create(liveId: string, messageId: MessageId): void {
    if (!this.entries.has(liveId)) {
      const entry: Entry = { liveId, messageId, replies: [], lastReply: 0 }
      this.entries.set(liveId, entry)
      this.byMessageId.set(messageId, entry)
    }
  }

  claim(messageId: MessageId, turn: number): void {
    const entry = this.byMessageId.get(messageId)
    if (entry && entry.turn === undefined) entry.turn = turn
  }

  discard(messageId: MessageId): void {
    const entry = this.byMessageId.get(messageId)
    if (entry !== undefined) {
      this.entries.delete(entry.liveId)
      this.byMessageId.delete(messageId)
    }
  }

  private audience(turn: number): Entry[] {
    const claimed = [...this.entries.values()].filter(entry => entry.turn === turn)
    const unanswered = claimed.filter(entry => entry.lastReply === 0)
    if (unanswered.length) return unanswered
    const latest = Math.max(0, ...claimed.map(entry => entry.lastReply))
    return claimed.filter(entry => entry.lastReply === latest)
  }

  commentaryAudience(turn: number): string[] {
    return this.audience(turn).map(entry => entry.liveId)
  }

  reply(turn: number, seq: number, text: string): void {
    const audience = this.audience(turn)
    if (!text || !audience.length) return
    const seen = this.seenReplies.get(turn) ?? new Set<number>()
    if (seen.has(seq)) return
    seen.add(seq)
    this.seenReplies.set(turn, seen)
    const number = ++this.replyNumber
    // Several requests may be consumed by one model step. This is a shared
    // response, not evidence that every individual request was fulfilled.
    const response = audience.length > 1
      ? `Shared worker response for requests ${audience.map(entry => entry.liveId).join(', ')}. Individual fulfillment is not verified.\n\n${text}`
      : text
    for (const entry of audience) {
      entry.replies.push(response)
      entry.lastReply = number
    }
  }

  end(turn: number): { liveId: string; text: string }[] {
    const results: { liveId: string; text: string }[] = []
    for (const entry of this.entries.values()) {
      if (entry.turn !== turn) continue
      results.push({ liveId: entry.liveId, text: entry.replies.join('\n\n') })
      this.entries.delete(entry.liveId)
      if (this.byMessageId.get(entry.messageId) === entry) {
        this.byMessageId.delete(entry.messageId)
      }
    }
    this.seenReplies.delete(turn)
    return results
  }
}
