/**
 * Verified pet chat-input registry and quick-chat Session reply tracker extracted from
 * `store-whisper-chat.ts` to keep whisper coordination and quick-chat tracking cleanly separated.
 */
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { addBoundedSet, lruSet } from './shared.ts'
import {
  BLOCKED_CHAT_REPLY_TEXT,
  extractAssistantTextFromBlocks,
  extractPetChatReplyText,
  hasAsciiControl,
  resolveChatTurnEndReplyText,
} from './store-text-helpers.ts'
import type { PetChatReplyView } from './types.ts'

/** Per-session quick-chat turn correlation state for `avenlo-pet` inputs. */
interface ChatSessionState {
  lastSeq?: number
  pendingRequestIds: string[]
  activeTurn?: {
    turn: number
    requestIds: string[]
    assistantText?: string
  } | undefined
}

/** Host lifecycle guards provided by {@link PetStore} to {@link PetChatStateTracker}. */
export interface PetChatStateHost {
  isActive(): boolean
  assertLive(): void
}

const VERIFIED_PET_MESSAGE_TTL_MS = 24 * 60 * 60_000

/**
 * Tracks in-memory Host-verified pet chat messages, accepted quick-chat request IDs,
 * and `watchChatReplies` reply broadcasting without touching disk.
 */
export class PetChatStateTracker {
  private readonly chatSessions = new Map<string, ChatSessionState>()
  private readonly trackedChatInputs = new Map<string, { sessionId: SessionId; createdAt: number }>()
  private readonly emittedChatReplies = new Set<string>()
  private readonly chatReplyObservers = new Set<(reply: PetChatReplyView) => void>()
  private readonly verifiedPetMessages = new Map<
    string,
    Map<string, { readonly requestId: string; readonly text: string; readonly at: number }>
  >()

  constructor(private readonly host: PetChatStateHost) {}

  /**
   * Record an accepted `avenlo-pet` quick-chat input request so its turn reply can be echoed.
   * @param sessionId - Owning root Session ID.
   * @param requestId - Unique quick-chat request ID.
   */
  trackChatInput(sessionId: SessionId, requestId: string): void {
    if (!this.host.isActive()) return
    const trimmed = requestId.trim()
    if (!trimmed || hasAsciiControl(trimmed)) return
    lruSet(this.trackedChatInputs, trimmed, { sessionId, createdAt: Date.now() }, 128)
  }

  /**
   * Record one Host-enqueued `avenlo-pet` message in memory for cross-plugin owner verification.
   * @param sessionId - Target Session ID.
   * @param messageId - Enqueued message ID.
   * @param requestId - Originating quick-chat request ID.
   * @param textValue - Verified plain user text sent by the pet.
   */
  recordVerifiedPetMessage(sessionId: string, messageId: string, requestId: string, textValue: string): void {
    if (!this.host.isActive()) return
    const sid = sessionId.trim()
    const mid = messageId.trim()
    const rid = requestId.trim()
    const normalizedText = textValue.trim()
    if (!sid || !mid || !rid || !normalizedText) return
    const now = Date.now()
    const perSession = this.verifiedPetMessages.get(sid)
      ?? new Map<string, { readonly requestId: string; readonly text: string; readonly at: number }>()
    for (const [id, entry] of perSession) {
      if (now - entry.at > VERIFIED_PET_MESSAGE_TTL_MS) perSession.delete(id)
    }
    lruSet(perSession, mid, { requestId: rid, text: normalizedText, at: now }, 128)
    lruSet(this.verifiedPetMessages, sid, perSession, 64)
  }

  private readValidVerifiedEntry(sessionId: string, messageId: string) {
    if (!this.host.isActive()) return undefined
    const perSession = this.verifiedPetMessages.get(sessionId)
    const entry = perSession?.get(messageId)
    if (entry === undefined) return undefined
    if (Date.now() - entry.at > VERIFIED_PET_MESSAGE_TTL_MS) {
      perSession?.delete(messageId)
      return undefined
    }
    return entry
  }

  /**
   * Look up verified non-empty text for a Host-enqueued `avenlo-pet` message within TTL.
   * @param sessionId - Target Session ID.
   * @param messageId - Enqueued message ID.
   * @returns Verified message text within TTL, or `undefined`.
   */
  verifiedPetTextForMessage(sessionId: string, messageId: string): string | undefined {
    return this.readValidVerifiedEntry(sessionId, messageId)?.text
  }

  /**
   * Verify whether `(sessionId, messageId)` matches a Host-enqueued `avenlo-pet` user message.
   * @param sessionId - Target Session ID.
   * @param messageId - Enqueued message ID.
   * @param requestId - Optional expected request ID to match.
   * @returns `true` if a matching unexpired verified pet message record exists.
   */
  isVerifiedPetMessage(sessionId: string, messageId: string, requestId?: string): boolean {
    const entry = this.readValidVerifiedEntry(sessionId, messageId)
    return entry !== undefined && (requestId === undefined || entry.requestId === requestId)
  }

  /**
   * Clear verified `avenlo-pet` records when its owning Session is disposed.
   * @param sessionId - Disposed Session ID.
   */
  clearVerifiedPetSession(sessionId: string): void {
    this.verifiedPetMessages.delete(sessionId)
  }

  private notifyChatReply(reply: PetChatReplyView): void {
    for (const listener of [...this.chatReplyObservers]) {
      try { listener(reply) }
      catch { process.emitWarning('pet: chat reply observer callback failed') }
    }
  }

  /**
   * Publish an ephemeral or custom concise chat reply into the active `watchChatReplies` stream.
   * @param input - Reply request ID, optional Session/turn metadata, and raw reply text.
   * @returns `true` if the reply was valid, deduplicated, and broadcast.
   */
  publishChatReply(input: { requestId: string; sessionId?: string; turn?: number; text: string }): boolean {
    if (!this.host.isActive()) return false
    const requestId = input.requestId.trim()
    if (!requestId || hasAsciiControl(requestId) || this.emittedChatReplies.has(requestId)) return false
    const concise = extractPetChatReplyText(input.text)
    if (concise === undefined) return false
    addBoundedSet(this.emittedChatReplies, requestId, 128)
    this.notifyChatReply({
      requestId,
      sessionId: input.sessionId ?? '',
      turn: input.turn ?? 0,
      text: concise,
      expiresAt: Date.now() + 15_000,
    })
    return true
  }

  /**
   * Subscribe to completed quick-chat replies originating from `source.kind === 'avenlo-pet'`.
   * @param listener - Callback invoked for each published reply view.
   * @returns Unsubscribe disposer function.
   */
  subscribeChatReplies(listener: (reply: PetChatReplyView) => void): () => void {
    this.host.assertLive()
    this.chatReplyObservers.add(listener)
    return () => { this.chatReplyObservers.delete(listener) }
  }

  /**
   * Stream completed quick-chat replies (`source.kind === 'avenlo-pet'`) until `signal` aborts.
   * @param signal - Cancellation signal ending the async stream.
   * @returns Async iterable yielding unexpired {@link PetChatReplyView} items.
   */
  async *watchChatReplies(signal: AbortSignal): AsyncIterable<PetChatReplyView> {
    signal.throwIfAborted()
    this.host.assertLive()
    const queue: PetChatReplyView[] = []
    let wake: (() => void) | undefined
    const off = this.subscribeChatReplies((reply) => {
      queue.push(reply)
      const notify = wake
      wake = undefined
      notify?.()
    })
    try {
      while (true) {
        signal.throwIfAborted()
        while (queue.length > 0) {
          const next = queue.shift()
          if (next !== undefined && next.expiresAt > Date.now()) {
            yield next
          }
        }
        await new Promise<void>((resolve, reject) => {
          const cleanup = () => {
            if (wake === onWake) wake = undefined
            signal.removeEventListener('abort', onAbort)
          }
          const onWake = () => { cleanup(); resolve() }
          const onAbort = () => {
            cleanup()
            const reason: unknown = signal.reason
            reject(reason instanceof Error ? reason : new Error('pet: chat reply stream aborted', { cause: reason }))
          }
          wake = onWake
          signal.addEventListener('abort', onAbort, { once: true })
          if (signal.aborted) onAbort()
          else if (queue.length > 0) onWake()
        })
      }
    } finally {
      off()
    }
  }

  /**
   * Observe Session lifecycle events to extract concise replies for `avenlo-pet` quick-chat turns.
   * @param session - Target Session emitting `event`.
   * @param event - Committed Session event.
   */
  observeChatSessionEvent(session: Session, event: SessionEvent): void {
    if (!this.host.isActive()) return
    if (typeof session.isOwnSeq === 'function' && typeof event.seq === 'number' && !session.isOwnSeq(event.seq)) {
      return
    }
    const sessionId = session.id
    if (typeof sessionId !== 'string' || sessionId.length === 0) return
    let state = this.chatSessions.get(sessionId)
    if (state === undefined) {
      state = { pendingRequestIds: [] }
      lruSet(this.chatSessions, sessionId, state, 64)
    }
    if (typeof event.seq === 'number') {
      if (state.lastSeq !== undefined && event.seq <= state.lastSeq) return
      state.lastSeq = event.seq
    }
    if (event.type === 'user/message') {
      const source = event.data.source as { kind?: unknown; requestId?: unknown }
      if (source.kind === 'runtime-context') return
      if (source.kind === 'avenlo-pet' && typeof source.requestId === 'string' && source.requestId.trim().length > 0) {
        const requestId = source.requestId.trim()
        this.trackedChatInputs.delete(requestId)
        if (state.activeTurn !== undefined) {
          if (!state.activeTurn.requestIds.includes(requestId)) {
            state.activeTurn.requestIds.push(requestId)
          }
        } else if (!state.pendingRequestIds.includes(requestId)) {
          state.pendingRequestIds.push(requestId)
          if (state.pendingRequestIds.length > 16) state.pendingRequestIds.shift()
        }
      } else if (state.activeTurn === undefined) {
        state.pendingRequestIds.length = 0
      }
      return
    }
    if (event.type === 'turn/start') {
      state.activeTurn = {
        turn: event.data.turn,
        requestIds: state.pendingRequestIds.splice(0),
      }
      return
    }
    if (event.type === 'assistant/message') {
      if (state.activeTurn === undefined || event.data.turn !== state.activeTurn.turn) return
      const joined = extractAssistantTextFromBlocks(event.data.message.content)
      if (joined.length > 0) {
        state.activeTurn.assistantText = joined
      }
      return
    }
    if (event.type === 'turn/end') {
      const active = state.activeTurn
      const emitReplyIds = (requestIds: readonly string[], turn: number, concise: string): void => {
        const now = Date.now()
        for (const requestId of requestIds) {
          if (this.emittedChatReplies.has(requestId)) continue
          addBoundedSet(this.emittedChatReplies, requestId, 128)
          this.trackedChatInputs.delete(requestId)
          this.notifyChatReply({ requestId, sessionId, turn, text: concise, expiresAt: now + 15_000 })
        }
      }
      const emitBlockedIfNeeded = (): void => {
        if (event.data.reason.kind !== 'blocked') return
        const ids: string[] = []
        for (const [reqId, tracked] of this.trackedChatInputs) {
          if (String(tracked.sessionId) === sessionId) ids.push(reqId)
        }
        if (ids.length > 0) emitReplyIds(ids, event.data.turn, BLOCKED_CHAT_REPLY_TEXT)
      }
      if (active === undefined || active.turn !== event.data.turn) {
        if (event.data.reason.kind !== 'completed') state.pendingRequestIds.length = 0
        emitBlockedIfNeeded()
        return
      }
      state.activeTurn = undefined
      if (active.requestIds.length === 0) {
        if (event.data.reason.kind === 'blocked') state.pendingRequestIds.length = 0
        emitBlockedIfNeeded()
        return
      }
      const concise = resolveChatTurnEndReplyText(event.data.reason.kind, active.assistantText)
      emitReplyIds(active.requestIds, event.data.turn, concise)
    }
  }

  /** Clear all in-memory quick-chat observers and correlation maps on store disposal. */
  dispose(): void {
    this.chatReplyObservers.clear()
    this.chatSessions.clear()
    this.trackedChatInputs.clear()
    this.verifiedPetMessages.clear()
  }
}
