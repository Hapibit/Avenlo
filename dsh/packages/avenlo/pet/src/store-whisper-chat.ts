/**
 * Whisper lifecycle coordination, silent bubble notices, verified pet chat-input registry,
 * and quick-chat Session reply tracking extracted from {@link PetStore}.
 * Strictly acyclic: depends only on leaf pet types/helpers and never imports `store.ts`.
 */
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Session, SessionEvent, UserMessage } from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { parsePetId } from './collection.ts'
import { MEME_DESCRIPTIONS } from './meme-descriptions.ts'
import { text } from './state.ts'
import {
  BLOCKED_CHAT_REPLY_TEXT,
  extractAssistantTextFromBlocks,
  extractPetChatReplyText,
  extractWhisperAssistantOutput,
  hasAsciiControl,
  isValidWhisperOutputText,
  normalizeSilentNoticePayload,
  pushBoundedWhisperLine,
  resolveChatTurnEndReplyText,
  sliceRecentWhisperLines,
  type PetSilentNoticeOptions,
} from './store-text-helpers.ts'
import type { PetChatReplyView, PetId, PetWhisperView } from './types.ts'
import { hasRecentWhisper, isRepeatedWhisper, parseWhisperOutput } from './whisper-output.ts'

/** 本地点击/轮换动作不归属任何会话；工具动作仍携带调用它的真实根会话。 */
export const PET_OWNER_SESSION = brandString<SessionId>('avenlo-pet-owner')

/** Active transient whisper request lease owned by one pet runtime. */
export interface WhisperRequest {
  token: symbol
  agent: Agent
  session: Session
  requestId: string
  message: UserMessage
  expiresAt: number
  generation: number
  turn?: number
  lastEventSeq?: number
  turnState?: { turn: number; inputs: number; matches: boolean; output?: string }
  imageName?: string
  result?: PetWhisperView
  controller?: AbortController
  timer?: ReturnType<typeof setTimeout>
}

/** Active silent notice bubble state projected onto one pet runtime. */
export interface PetSilentNoticeState {
  result: PetWhisperView
  expiresAt: number
  timer?: ReturnType<typeof setTimeout> | undefined
}

/** Event emitted when a silent notice bubble is projected onto a ready pet. */
export interface PetSilentNoticeEvent {
  readonly petId: PetId
  readonly sessionId: SessionId
  readonly text: string
  readonly at: number
  readonly noticeId?: string
}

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

/** Minimal structural slice of a pet runtime required by {@link PetWhisperCoordinator}. */
export interface WhisperRuntimeSlot {
  readonly state: { readonly enabled: boolean }
  readonly pending: unknown
  readonly generation: number
  readonly ready: boolean
  readonly writing: boolean
  whisper: WhisperRequest | undefined
  notice?: PetSilentNoticeState | undefined
  readonly lastWhisperBySession: WeakMap<Session, string>
}

/** Host callbacks provided by {@link PetStore} to {@link PetWhisperCoordinator}. */
export interface PetWhisperHost<TRuntime extends WhisperRuntimeSlot> {
  isActive(): boolean
  assertLive(): void
  getRuntime(petId: PetId): TRuntime
  peekRuntime(petId: PetId): TRuntime | undefined
  entries(): IterableIterator<[PetId, TRuntime]>
  values(): IterableIterator<TRuntime>
  onWhisperChanged(runtime: TRuntime): void
  scheduleDeferredRemoval(run: () => void): void
}

/** Host lifecycle guards provided by {@link PetStore} to {@link PetChatStateTracker}. */
export interface PetChatStateHost {
  isActive(): boolean
  assertLive(): void
}

/**
 * Coordinates transient pet whispers, recent-whisper ring buffers, silent notices,
 * and whisper Session/Agent lifecycle observers for a {@link PetStore}.
 */
export class PetWhisperCoordinator<TRuntime extends WhisperRuntimeSlot> {
  private readonly recentWhispers: string[] = []
  private readonly recentWhispersBySession = new WeakMap<Session, string[]>()
  private readonly silentNoticeObservers = new Set<(notice: PetSilentNoticeEvent) => void>()

  constructor(private readonly host: PetWhisperHost<TRuntime>) {}

  private removeWhisperInput(request: WhisperRequest): void {
    if (request.turn !== undefined) return
    const queued = [...request.agent.inbox.nextTurn, ...request.agent.inbox.nextStep].find(
      message => message.id === request.message.id,
    )
    if (queued !== undefined && isDeepStrictEqual(queued, request.message)) {
      request.agent.inbox.remove(request.message.id)
    }
  }

  private rememberWhisper(line: string, session?: Session): void {
    pushBoundedWhisperLine(this.recentWhispers, line)
    if (session !== undefined) {
      let scoped = this.recentWhispersBySession.get(session)
      if (scoped === undefined) {
        scoped = []
        this.recentWhispersBySession.set(session, scoped)
      }
      pushBoundedWhisperLine(scoped, line)
    }
  }

  /**
   * Read the most recent published whisper lines across all pets (bounded to at most 6).
   * @param limit - Maximum number of recent whisper lines to return.
   * @returns Most recent whisper lines in chronological order.
   */
  recentWhisperLines(limit = 6): readonly string[] {
    return sliceRecentWhisperLines(this.recentWhispers, limit)
  }

  /**
   * Read the most recent published whisper lines scoped to a single Session.
   * @param session - Target root Session instance.
   * @param limit - Maximum number of recent whisper lines to return.
   * @returns Most recent whisper lines scoped to `session`.
   */
  recentWhisperLinesFor(session: Session, limit = 6): readonly string[] {
    const scoped = this.recentWhispersBySession.get(session) ?? []
    return sliceRecentWhisperLines(scoped, limit)
  }

  /** Clear any active silent notice timer and payload on `runtime`. */
  private clearNotice(runtime: TRuntime): void {
    if (runtime.notice?.timer !== undefined) clearTimeout(runtime.notice.timer)
    delete runtime.notice
  }

  /**
   * Clear active whisper state on `runtime` and optionally remove its queued inbox input.
   * @param runtime - Target live pet runtime.
   * @param removal - Inbox removal mode (`'now'`, `'deferred'`, or `'none'`).
   * @returns `true` when an active whisper request was cleared.
   */
  clearWhisper(runtime: TRuntime, removal: 'now' | 'deferred' | 'none'): boolean {
    if (removal === 'deferred') this.clearNotice(runtime)
    const request = runtime.whisper
    if (request === undefined) return false
    runtime.whisper = undefined
    request.controller?.abort()
    if (request.timer !== undefined) clearTimeout(request.timer)
    if (removal === 'now') this.removeWhisperInput(request)
    else if (removal === 'deferred' && request.turn === undefined) {
      // Session observers cannot append reentrantly; queued removal follows the current stack.
      this.host.scheduleDeferredRemoval(() => { this.removeWhisperInput(request) })
    }
    return true
  }

  private scheduleWhisperExpiry(runtime: TRuntime, request: WhisperRequest): void {
    const delay = Math.min(2_147_483_647, Math.max(0, request.expiresAt - Date.now()))
    request.timer = setTimeout(() => {
      if (runtime.whisper !== request) return
      if (request.expiresAt > Date.now()) { this.scheduleWhisperExpiry(runtime, request); return }
      this.clearWhisper(runtime, 'deferred')
      this.host.onWhisperChanged(runtime)
    }, delay)
    request.timer.unref()
  }

  /**
   * Register a transient whisper lease for a live root Session before enqueuing input.
   * @param petId - Target pet identifier.
   * @param agent - Owning live root Agent instance.
   * @param requestId - Unique whisper request identifier.
   * @param message - Whisper user message payload matching `requestId`.
   * @param expiresAt - Lease expiration timestamp in epoch milliseconds.
   * @param signal - Cancellation signal for the whisper request.
   * @param imageName - Optional meme image key from `MEME_DESCRIPTIONS`.
   * @returns Opaque lease token bound to this whisper request.
   */
  beginWhisperFor(
    petId: PetId,
    agent: Agent,
    requestId: string,
    message: UserMessage,
    expiresAt: number,
    signal: AbortSignal,
    imageName?: string,
  ): symbol {
    signal.throwIfAborted()
    if (imageName !== undefined && !Object.hasOwn(MEME_DESCRIPTIONS, imageName)) throw new Error('pet: unknown image')
    const id = parsePetId(petId), runtime = this.host.getRuntime(id)
    const agents = agent.ctx.get('agents')
    if (agents?.get(agent.id) !== agent || !agents.roots().includes(agent) || agent.id !== agent.session.id) {
      throw new Error('pet: live root session required')
    }
    text(requestId)
    if (message.source.kind !== 'avenlo-pet-whisper' || message.source.petId !== id
      || message.source.sessionId !== agent.session.id || message.source.requestId !== requestId) {
      throw new Error('pet: whisper session or request identity mismatch')
    }
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) throw new Error('pet: whisper request expired')
    if (!runtime.state.enabled || !runtime.ready || runtime.pending || runtime.writing) {
      throw new Error('pet: whisper renderer unavailable')
    }
    for (const other of this.host.values()) {
      const active = other.whisper
      if (active !== undefined && active.expiresAt > Date.now() && active.requestId === requestId) {
        throw new Error('pet: whisper request identity already in use')
      }
    }
    if (runtime.whisper !== undefined && runtime.whisper.expiresAt > Date.now() && runtime.whisper.result === undefined) {
      throw new Error('pet: whisper request pending')
    }
    this.clearWhisper(runtime, 'deferred')
    const request: WhisperRequest = {
      token: Symbol('pet whisper lease'),
      agent,
      session: agent.session,
      requestId,
      message: structuredClone(message),
      expiresAt,
      generation: runtime.generation,
      ...(imageName === undefined ? {} : { imageName }),
    }
    runtime.whisper = request
    this.scheduleWhisperExpiry(runtime, request)
    this.host.onWhisperChanged(runtime)
    return request.token
  }

  /**
   * Synchronously re-verify an unqueued whisper lease without notifying observers.
   * @param petId - Target pet identifier.
   * @param agent - Owning live root Agent instance.
   * @param requestId - Whisper request identifier.
   * @param message - Expected whisper user message payload.
   * @param token - Lease token returned by {@link beginWhisperFor}.
   * @returns `true` if the lease is still pending, valid, and unqueued.
   */
  isWhisperPendingFor(
    petId: PetId,
    agent: Agent,
    requestId: string,
    message: UserMessage,
    token: symbol,
  ): boolean {
    const runtime = this.host.getRuntime(petId), request = runtime.whisper
    if (request === undefined || request.token !== token || request.agent !== agent || request.session !== agent.session
      || request.requestId !== requestId
      || request.turn !== undefined || request.result !== undefined || request.expiresAt <= Date.now()
      || request.generation !== runtime.generation || !runtime.state.enabled || !runtime.ready || runtime.pending || runtime.writing
      || !isDeepStrictEqual(request.message, message)) return false
    const agents = agent.ctx.get('agents')
    return agents?.get(agent.id) === agent && agents.roots().includes(agent) && agent.id === agent.session.id
  }

  /**
   * Attach an independent AbortController to a still-pending transient whisper request.
   * @param petId - Target pet identifier.
   * @param agent - Owning live root Agent instance.
   * @param requestId - Whisper request identifier.
   * @param message - Expected whisper user message payload.
   * @param token - Lease token returned by {@link beginWhisperFor}.
   * @param controller - Abort controller cancelled when the whisper lease is cleared.
   * @returns `true` if the controller was attached to the matching pending lease.
   */
  attachTransientWhisper(
    petId: PetId,
    agent: Agent,
    requestId: string,
    message: UserMessage,
    token: symbol,
    controller: AbortController,
  ): boolean {
    if (!this.isWhisperPendingFor(petId, agent, requestId, message, token)) return false
    const request = this.host.getRuntime(petId).whisper
    if (request === undefined) return false
    request.controller = controller
    return true
  }

  /**
   * Publish transient whisper text onto a still-valid pending lease.
   * @param petId - Target pet identifier.
   * @param agent - Owning live root Agent instance.
   * @param requestId - Whisper request identifier.
   * @param message - Expected whisper user message payload.
   * @param token - Lease token returned by {@link beginWhisperFor}.
   * @param output - Raw model or fallback whisper output text.
   * @param avoidRepeat - When `true`, rejects output duplicating recent whispers.
   * @returns `true` when the whisper output was validated and published.
   */
  completeTransientWhisper(
    petId: PetId,
    agent: Agent,
    requestId: string,
    message: UserMessage,
    token: symbol,
    output: string,
    avoidRepeat = false,
  ): boolean {
    if (!this.host.isActive() || this.host.peekRuntime(petId) === undefined) return false
    if (!this.isWhisperPendingFor(petId, agent, requestId, message, token)) return false
    const runtime = this.host.getRuntime(petId), request = runtime.whisper
    const line = parseWhisperOutput(output)
    if (request === undefined || request.controller?.signal.aborted || !line
      || hasAsciiControl(line) || Buffer.byteLength(line) > 256) return false
    const previous = this.previousWhisperText(petId, request.session)
    if (avoidRepeat && ((previous !== undefined && isRepeatedWhisper(line, previous))
      || hasRecentWhisper(line, this.recentWhispers))) return false
    request.result = {
      petId,
      sessionId: agent.session.id,
      requestId,
      generation: request.generation,
      text: line,
      expiresAt: request.expiresAt,
      ...(request.imageName === undefined ? {} : { imageName: request.imageName }),
    }
    runtime.lastWhisperBySession.set(request.session, line)
    this.rememberWhisper(line, request.session)
    this.host.onWhisperChanged(runtime)
    return true
  }

  /**
   * Read the previous published whisper text for `(petId, session)`.
   * @param petId - Target pet identifier.
   * @param session - Target Session instance.
   * @returns Previous whisper text for `(petId, session)`, or `undefined`.
   */
  previousWhisperText(petId: PetId, session: Session): string | undefined {
    return this.host.peekRuntime(petId)?.lastWhisperBySession.get(session)
  }

  /**
   * Discard an unfinished transient whisper safely even after deletion or store shutdown.
   * @param petId - Target pet identifier.
   * @param requestId - Whisper request identifier.
   * @param token - Lease token returned by {@link beginWhisperFor}.
   */
  failTransientWhisper(petId: PetId, requestId: string, token: symbol): void {
    if (!this.host.isActive() || this.host.peekRuntime(petId) === undefined) return
    this.cancelWhisperFor(petId, requestId, token)
  }

  /**
   * Cancel a matching whisper request on `petId` and remove queued input if not yet claimed.
   * @param petId - Target pet identifier.
   * @param requestId - Whisper request identifier.
   * @param token - Optional lease token to verify ownership before cancelling.
   * @returns `true` if a matching active whisper was cancelled.
   */
  cancelWhisperFor(petId: PetId, requestId: string, token?: symbol): boolean {
    const runtime = this.host.getRuntime(petId), request = runtime.whisper
    if (request === undefined || request.requestId !== text(requestId) || (token !== undefined && request.token !== token)) {
      return false
    }
    try { this.clearWhisper(runtime, 'now') } finally { this.host.onWhisperChanged(runtime) }
    return true
  }

  /**
   * Project a transient silent bubble onto enabled, ready pets without touching Session history or TTS.
   * @param sessionId - Target root Session ID, or `null` for owner-scoped notices.
   * @param noticeText - Display text for the silent notice bubble.
   * @param ttlMs - Lifetime in milliseconds before auto-clearing (default `6_000`).
   * @param options - Optional interactive bubble metadata.
   * @returns `true` if at least one ready pet displayed the notice.
   */
  pushSilentNotice(
    sessionId: SessionId | null,
    noticeText: string,
    ttlMs = 6_000,
    options?: PetSilentNoticeOptions,
  ): boolean {
    if (!this.host.isActive()) return false
    const payload = normalizeSilentNoticePayload(noticeText, ttlMs, options)
    if (payload === undefined) return false
    const now = Date.now()
    const expiresAt = now + payload.ttlMs
    const targetSession = sessionId ?? PET_OWNER_SESSION
    const requestId = payload.noticeId ?? `notice-${randomUUID()}`
    let projected = false
    for (const [petId, runtime] of this.host.entries()) {
      if (!runtime.state.enabled || !runtime.ready || runtime.writing || runtime.whisper !== undefined) continue
      this.clearNotice(runtime)
      const notice: PetSilentNoticeState = {
        result: {
          petId,
          sessionId: targetSession,
          requestId,
          generation: runtime.generation,
          text: payload.text,
          expiresAt,
          silentNotice: true,
          ...(payload.noticeId === undefined ? {} : { noticeId: payload.noticeId }),
          ...(payload.actions === undefined ? {} : { actions: payload.actions }),
          ...(payload.priority === undefined ? {} : { priority: payload.priority }),
          ...(payload.actionHint === undefined ? {} : { actionHint: payload.actionHint }),
          ...(payload.imageName === undefined ? {} : { imageName: payload.imageName }),
          ...(payload.capsule === undefined ? {} : { capsule: payload.capsule }),
          ...(payload.walkTarget === undefined ? {} : { walkTarget: payload.walkTarget }),
        } satisfies PetWhisperView,
        expiresAt,
      }
      const timer = setTimeout(() => {
        if (runtime.notice !== notice) return
        runtime.notice = undefined
        this.host.onWhisperChanged(runtime)
      }, payload.ttlMs)
      timer.unref()
      notice.timer = timer
      runtime.notice = notice
      this.host.onWhisperChanged(runtime)
      for (const listener of [...this.silentNoticeObservers]) {
        try {
          listener({
            petId,
            sessionId: targetSession,
            text: payload.text,
            at: now,
            ...(payload.noticeId === undefined ? {} : { noticeId: payload.noticeId }),
          })
        } catch {
          process.emitWarning('pet: silent notice observer callback failed')
        }
      }
      projected = true
    }
    return projected
  }

  /**
   * Subscribe to silent notices delivered onto ready pets.
   * @param listener - Callback invoked for each projected silent notice.
   * @returns Unsubscribe disposer function.
   */
  subscribeSilentNotices(listener: (notice: PetSilentNoticeEvent) => void): () => void {
    this.host.assertLive()
    this.silentNoticeObservers.add(listener)
    return () => { this.silentNoticeObservers.delete(listener) }
  }

  /**
   * Clear all active silent notices immediately across every pet runtime.
   * @returns `true` if any active silent notice was cleared.
   */
  clearSilentNotices(): boolean {
    if (!this.host.isActive()) return false
    let cleared = false
    for (const runtime of this.host.values()) {
      if (runtime.notice === undefined) continue
      this.clearNotice(runtime)
      this.host.onWhisperChanged(runtime)
      cleared = true
    }
    return cleared
  }

  /**
   * Read the currently active whisper or silent-notice view for `runtime`.
   * @param runtime - Target live pet runtime.
   * @returns Active unexpired whisper or notice view, or `null`.
   */
  runtimeWhisper(runtime: TRuntime): PetWhisperView | null {
    const request = runtime.whisper
    if (request?.result !== undefined && request.expiresAt > Date.now() && request.generation === runtime.generation
      && runtime.ready && runtime.state.enabled && !runtime.writing) {
      return { ...request.result }
    }
    const notice = runtime.notice
    if (notice !== undefined && notice.expiresAt > Date.now() && notice.result.generation === runtime.generation
      && runtime.ready && runtime.state.enabled && !runtime.writing && runtime.whisper === undefined) {
      return { ...notice.result }
    }
    return null
  }

  /**
   * Read the unexpired whisper view for `petId`.
   * @param petId - Target pet identifier.
   * @returns Active unexpired whisper or notice view, or `null`.
   */
  whisperFor(petId: PetId): PetWhisperView | null {
    return this.runtimeWhisper(this.host.getRuntime(petId))
  }

  /**
   * Track attachment of an Agent turn to a pending whisper request.
   * @param agent - Agent claiming the queued whisper message.
   * @param message - Claimed whisper user message.
   * @param turn - Assigned Session turn number.
   */
  observeWhisperClaim(agent: Agent, message: UserMessage, turn: number): void {
    if (!this.host.isActive()) return
    for (const runtime of this.host.values()) {
      const request = runtime.whisper
      if (request === undefined || request.agent !== agent || request.message.id !== message.id || request.result !== undefined) {
        continue
      }
      if (!isDeepStrictEqual(request.message, message) || request.expiresAt <= Date.now() || !Number.isSafeInteger(turn)) {
        this.clearWhisper(runtime, 'none')
        this.host.onWhisperChanged(runtime)
      } else {
        request.turn = turn
      }
    }
  }

  /**
   * Discard pending whisper requests whose queued input was dropped or replaced.
   * @param agent - Owning Agent instance.
   * @param message - Discarded queued whisper user message.
   */
  observeWhisperDiscard(agent: Agent, message: UserMessage): void {
    if (!this.host.isActive()) return
    for (const runtime of this.host.values()) {
      const request = runtime.whisper
      if (request?.agent !== agent || request.message.id !== message.id || request.turn !== undefined) continue
      this.clearWhisper(runtime, 'none')
      this.host.onWhisperChanged(runtime)
    }
  }

  /**
   * Clear whisper state owned by a disposed Agent instance.
   * @param agent - Disposed Agent instance.
   */
  observeWhisperAgentDisposed(agent: Agent): void {
    if (!this.host.isActive()) return
    for (const runtime of this.host.values()) {
      if (runtime.whisper?.agent !== agent) continue
      this.clearWhisper(runtime, 'none')
      this.host.onWhisperChanged(runtime)
    }
  }

  /**
   * Advance matching whisper requests as Session events commit.
   * @param session - Target Session emitting `event`.
   * @param event - Committed Session event.
   */
  observeWhisperSessionEvent(session: Session, event: SessionEvent): void {
    if (!this.host.isActive() || !session.isOwnSeq(event.seq)) return
    for (const [petId, runtime] of this.host.entries()) {
      const request = runtime.whisper
      if (request === undefined || request.session !== session) continue
      if (event.type === 'turn/end' && event.data.reason.kind !== 'completed') {
        if (event.data.reason.kind === 'aborted' || request.result === undefined) {
          this.clearWhisper(runtime, 'none')
          this.host.onWhisperChanged(runtime)
        }
        continue
      }
      if (request.result !== undefined) continue
      if (request.lastEventSeq !== undefined && event.seq <= request.lastEventSeq) continue
      request.lastEventSeq = event.seq
      if (event.type === 'turn/start') {
        request.turnState = { turn: event.data.turn, inputs: 0, matches: false }
        continue
      }
      const state = request.turnState
      if (state === undefined) continue
      if (event.type === 'user/message' && (event.data.source.kind as string) !== 'runtime-context') {
        state.inputs++
        state.matches ||= isDeepStrictEqual(event.data, request.message)
      } else if (event.type === 'assistant/message' && event.data.turn === state.turn) {
        // Reasoning is recorded by the Session but never copied into a pet bubble.
        const output = extractWhisperAssistantOutput(event.data.message.content)
        if (output !== undefined) state.output = output
        else delete state.output
      }
      if (event.type !== 'turn/end' || request.turn !== event.data.turn || state.turn !== event.data.turn) continue
      const { inputs, matches, output } = state
      if (event.data.reason.kind === 'completed' && inputs === 1 && matches && isValidWhisperOutputText(output)
        && request.expiresAt > Date.now()
        && runtime.generation === request.generation && runtime.ready && runtime.state.enabled && !runtime.writing) {
        if (request.timer !== undefined) { clearTimeout(request.timer); delete request.timer }
        request.result = {
          petId,
          requestId: request.requestId,
          sessionId: session.id,
          messageId: request.message.id,
          turn: event.data.turn,
          generation: request.generation,
          text: output,
          expiresAt: request.expiresAt,
        }
        runtime.lastWhisperBySession.set(session, output)
        this.rememberWhisper(output, session)
      } else {
        this.clearWhisper(runtime, 'none')
      }
      this.host.onWhisperChanged(runtime)
    }
  }

  /** Release observer sets on store disposal. */
  dispose(): void {
    this.silentNoticeObservers.clear()
  }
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
    this.trackedChatInputs.set(trimmed, { sessionId, createdAt: Date.now() })
    while (this.trackedChatInputs.size > 128) {
      const oldest = this.trackedChatInputs.keys().next()
      if (oldest.done) break
      this.trackedChatInputs.delete(oldest.value)
    }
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
    let perSession = this.verifiedPetMessages.get(sid)
    if (perSession !== undefined) {
      for (const [id, entry] of perSession) {
        if (now - entry.at > VERIFIED_PET_MESSAGE_TTL_MS) perSession.delete(id)
      }
      this.verifiedPetMessages.delete(sid)
    } else {
      perSession = new Map()
    }
    perSession.set(mid, { requestId: rid, text: normalizedText, at: now })
    while (perSession.size > 128) {
      const oldest = perSession.keys().next()
      if (oldest.done) break
      perSession.delete(oldest.value)
    }
    this.verifiedPetMessages.set(sid, perSession)
    while (this.verifiedPetMessages.size > 64) {
      const oldest = this.verifiedPetMessages.keys().next()
      if (oldest.done) break
      this.verifiedPetMessages.delete(oldest.value)
    }
  }

  /**
   * Look up verified non-empty text for a Host-enqueued `avenlo-pet` message within TTL.
   * @param sessionId - Target Session ID.
   * @param messageId - Enqueued message ID.
   * @returns Verified message text within TTL, or `undefined`.
   */
  verifiedPetTextForMessage(sessionId: string, messageId: string): string | undefined {
    if (!this.host.isActive()) return undefined
    const perSession = this.verifiedPetMessages.get(sessionId)
    if (perSession === undefined) return undefined
    const entry = perSession.get(messageId)
    if (entry === undefined) return undefined
    if (Date.now() - entry.at > VERIFIED_PET_MESSAGE_TTL_MS) {
      perSession.delete(messageId)
      return undefined
    }
    return entry.text
  }

  /**
   * Verify whether `(sessionId, messageId)` matches a Host-enqueued `avenlo-pet` user message.
   * @param sessionId - Target Session ID.
   * @param messageId - Enqueued message ID.
   * @param requestId - Optional expected request ID to match.
   * @returns `true` if a matching unexpired verified pet message record exists.
   */
  isVerifiedPetMessage(sessionId: string, messageId: string, requestId?: string): boolean {
    if (!this.host.isActive()) return false
    const perSession = this.verifiedPetMessages.get(sessionId)
    if (perSession === undefined) return false
    const entry = perSession.get(messageId)
    if (entry === undefined) return false
    if (Date.now() - entry.at > VERIFIED_PET_MESSAGE_TTL_MS) {
      perSession.delete(messageId)
      return false
    }
    if (requestId !== undefined && entry.requestId !== requestId) return false
    return true
  }

  /**
   * Clear verified `avenlo-pet` records when its owning Session is disposed.
   * @param sessionId - Disposed Session ID.
   */
  clearVerifiedPetSession(sessionId: string): void {
    this.verifiedPetMessages.delete(sessionId)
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
    this.emittedChatReplies.add(requestId)
    while (this.emittedChatReplies.size > 128) {
      const oldest = this.emittedChatReplies.values().next()
      if (oldest.done) break
      this.emittedChatReplies.delete(oldest.value)
    }
    const reply: PetChatReplyView = {
      requestId,
      sessionId: input.sessionId ?? '',
      turn: input.turn ?? 0,
      text: concise,
      expiresAt: Date.now() + 15_000,
    }
    for (const listener of [...this.chatReplyObservers]) {
      try { listener(reply) }
      catch { process.emitWarning('pet: chat reply observer callback failed') }
    }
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
      this.chatSessions.set(sessionId, state)
      while (this.chatSessions.size > 64) {
        const oldest = this.chatSessions.keys().next()
        if (oldest.done) break
        this.chatSessions.delete(oldest.value)
      }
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
          this.emittedChatReplies.add(requestId)
          this.trackedChatInputs.delete(requestId)
          while (this.emittedChatReplies.size > 128) {
            const oldest = this.emittedChatReplies.values().next()
            if (oldest.done) break
            this.emittedChatReplies.delete(oldest.value)
          }
          const reply: PetChatReplyView = {
            requestId,
            sessionId,
            turn,
            text: concise,
            expiresAt: now + 15_000,
          }
          for (const listener of [...this.chatReplyObservers]) {
            try { listener(reply) }
            catch { process.emitWarning('pet: chat reply observer callback failed') }
          }
        }
      }
      const drainTrackedForSession = (): string[] => {
        const ids: string[] = []
        for (const [reqId, tracked] of this.trackedChatInputs) {
          if (String(tracked.sessionId) === sessionId) ids.push(reqId)
        }
        return ids
      }
      if (active === undefined || active.turn !== event.data.turn) {
        if (event.data.reason.kind !== 'completed') state.pendingRequestIds.length = 0
        if (event.data.reason.kind === 'blocked') {
          const blockedIds = drainTrackedForSession()
          if (blockedIds.length > 0) {
            emitReplyIds(blockedIds, event.data.turn, BLOCKED_CHAT_REPLY_TEXT)
          }
        }
        return
      }
      state.activeTurn = undefined
      if (active.requestIds.length === 0) {
        if (event.data.reason.kind === 'blocked') {
          state.pendingRequestIds.length = 0
          const blockedIds = drainTrackedForSession()
          if (blockedIds.length > 0) {
            emitReplyIds(blockedIds, event.data.turn, BLOCKED_CHAT_REPLY_TEXT)
          }
        }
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
