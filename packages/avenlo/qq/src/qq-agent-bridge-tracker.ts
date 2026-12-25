/**
 * Pure session event readers and per-task turn isolation state machine for `qq-agent-bridge.ts`.
 *
 * Prevents concurrent desktop turns from leaking `assistant/message` text or settling/aborting
 * a QQ-initiated remote task prematurely when `agent.inbox` is unavailable.
 *
 * @module packages/avenlo/qq/src/qq-agent-bridge-tracker.ts
 */

import type { StructuralSessionEvent } from './qq-agent-bridge-helpers.ts'
import { isRecord } from './qq-shared-utils.ts'

/** Result of inspecting `agent.inbox` for still-queued owned QQ bridge messages. */
export type OwnedInboxQueueState = 'queued' | 'not_queued' | 'unavailable'

/**
 * Extract pure visible assistant text from a single `assistant/message` content array.
 * Returns `null` whenever any `tool-call` block is present (intermediate tool step) or no text exists;
 * `reasoning` blocks are always excluded so thinking traces and tool JSON never leak to QQ.
 * @param content - Assistant message content block list.
 * @returns Pure text reply or `null`.
 */
export function extractPureAssistantText(content: unknown): string | null {
  if (!Array.isArray(content)) return null
  const parts: string[] = []
  for (const block of content) {
    if (!isRecord(block)) continue
    if (block.type === 'tool-call') return null
    if (block.type === 'text' && typeof block.text === 'string') {
      const trimmed = block.text.trim()
      if (trimmed) parts.push(trimmed)
    }
  }
  return parts.length > 0 ? parts.join('\n') : null
}

/**
 * Read the message ID from a `user/message` session event across supported host payload shapes.
 * @param event - Session event to inspect.
 * @returns Trimmed message ID or `null`.
 */
export function readUserMessageIdFromEvent(event: StructuralSessionEvent): string | null {
  if (event.type !== 'user/message') return null
  if (isRecord(event.data)) {
    if (typeof event.data.id === 'string' && event.data.id.trim()) return event.data.id.trim()
    if (isRecord(event.data.message) && typeof event.data.message.id === 'string' && event.data.message.id.trim()) {
      return event.data.message.id.trim()
    }
  }
  if (isRecord(event.message) && typeof event.message.id === 'string' && event.message.id.trim()) {
    return event.message.id.trim()
  }
  return null
}

/**
 * Extract the raw content block array from an `assistant/message` session event.
 * @param event - Session event to inspect.
 * @returns Content array or `null`.
 */
export function readAssistantMessageContentFromEvent(event: StructuralSessionEvent): unknown {
  if (event.type !== 'assistant/message') return null
  if (isRecord(event.data)) {
    if (isRecord(event.data.message) && Array.isArray(event.data.message.content)) {
      return event.data.message.content
    }
    if (Array.isArray(event.data.content)) {
      return event.data.content
    }
  }
  if (isRecord(event.message) && Array.isArray(event.message.content)) {
    return event.message.content
  }
  return null
}

/**
 * Read the terminal outcome classification (`completed` | `aborted` | `error`) from a `turn/end` event.
 * @param event - Session `turn/end` event.
 * @returns Outcome kind and optional raw diagnostic message.
 */
export function readTurnEndOutcome(event: StructuralSessionEvent): {
  readonly kind: 'completed' | 'aborted' | 'error'
  readonly errorMessage?: string | undefined
} {
  const data = isRecord(event.data) ? event.data : undefined
  const reason = isRecord(data?.reason) ? data.reason : undefined
  const kind = typeof reason?.kind === 'string' ? reason.kind : 'completed'
  if (kind === 'aborted') return { kind: 'aborted' }
  if (kind === 'error') {
    const errObj = isRecord(reason?.error) ? reason.error : undefined
    const msg = typeof errObj?.message === 'string' ? errObj.message.trim() : ''
    return { kind: 'error', ...(msg ? { errorMessage: msg } : {}) }
  }
  return { kind: 'completed' }
}

/**
 * Per-task turn isolation state machine that prevents a QQ-initiated `steer` or racing `followup`
 * from leaking a concurrent desktop turn's `assistant/message` or settling/unlocking early on desktop's `turn/end`.
 */
export interface BridgeTurnTracker {
  readonly addOwnedMessageId: (messageId: string) => void
  readonly removeOwnedMessageId: (messageId: string) => void
  readonly getReplyFloorSeq: () => number
  readonly canReadFallback: () => boolean
  readonly observeInboxDiscarded: (messageId: string) =>
    | { readonly action: 'ignore' }
    | { readonly action: 'all_discarded' }
  readonly observe: (event: StructuralSessionEvent) =>
    | { readonly action: 'ignore'; readonly clearReply?: boolean | undefined }
    | { readonly action: 'assistant_text'; readonly text: string }
    | { readonly action: 'settle_turn'; readonly event: StructuralSessionEvent }
}

/**
 * Create a per-task {@link BridgeTurnTracker} requiring `ours_active` before accepting
 * `assistant/message` or settling `turn/end` while owned message IDs remain unadmitted.
 * @param params - Initial owned message ID, dispatch mode, floor seq, and optional inbox probe.
 * @returns Isolated turn tracker instance.
 */
export function createBridgeTurnTracker(params: {
  readonly initialMessageId: string
  readonly dispatchMode: 'followup' | 'steer'
  readonly startSeq: number
  readonly inspectInbox?: ((ownedIds: ReadonlySet<string>) => OwnedInboxQueueState) | undefined
}): BridgeTurnTracker {
  const ownedIds = new Set<string>([params.initialMessageId])
  const pendingOwnedIds = new Set<string>([params.initialMessageId])
  let phase: 'followup_pending' | 'awaiting_our_user_message' | 'ours_active' =
    params.dispatchMode === 'steer' ? 'awaiting_our_user_message' : 'followup_pending'
  let replyFloorSeq = params.startSeq

  const checkInbox = (): OwnedInboxQueueState => (
    params.inspectInbox ? params.inspectInbox(ownedIds) : 'unavailable'
  )

  return {
    addOwnedMessageId(messageId: string): void {
      if (!messageId) return
      ownedIds.add(messageId)
      pendingOwnedIds.add(messageId)
    },
    removeOwnedMessageId(messageId: string): void {
      if (!messageId) return
      ownedIds.delete(messageId)
      pendingOwnedIds.delete(messageId)
    },
    getReplyFloorSeq(): number {
      return replyFloorSeq
    },
    canReadFallback(): boolean {
      return phase === 'ours_active' && checkInbox() !== 'queued'
    },
    observeInboxDiscarded(messageId: string) {
      if (!messageId || !ownedIds.has(messageId)) return { action: 'ignore' }
      pendingOwnedIds.delete(messageId)
      if (phase === 'ours_active') return { action: 'ignore' }
      if (pendingOwnedIds.size > 0 || checkInbox() === 'queued') return { action: 'ignore' }
      return { action: 'all_discarded' }
    },
    observe(event: StructuralSessionEvent) {
      if (event.type === 'user/message') {
        const msgId = readUserMessageIdFromEvent(event)
        if (msgId && ownedIds.has(msgId)) {
          pendingOwnedIds.delete(msgId)
          phase = 'ours_active'
          if (typeof event.seq === 'number') replyFloorSeq = event.seq
        } else if (phase === 'followup_pending') {
          phase = 'awaiting_our_user_message'
        }
        return { action: 'ignore', clearReply: true }
      }
      if (event.type === 'assistant/message') {
        // Guard against concurrent desktop turns when `agent.inbox` is unavailable.
        if (phase !== 'ours_active' && (pendingOwnedIds.size > 0 || checkInbox() === 'queued')) {
          return { action: 'ignore' }
        }
        const pure = extractPureAssistantText(readAssistantMessageContentFromEvent(event))
        return pure !== null ? { action: 'assistant_text', text: pure } : { action: 'ignore' }
      }
      if (event.type === 'turn/end') {
        if (checkInbox() === 'queued') {
          phase = 'awaiting_our_user_message'
          return { action: 'ignore', clearReply: true }
        }
        // Keep tracking while owned message IDs remain unadmitted unless inbox proves they were drained.
        if (phase !== 'ours_active' && pendingOwnedIds.size > 0 && checkInbox() !== 'not_queued') {
          return { action: 'ignore', clearReply: true }
        }
        return { action: 'settle_turn', event }
      }
      return { action: 'ignore' }
    },
  }
}
