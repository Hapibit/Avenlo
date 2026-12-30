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
import { pickDefined } from './shared.ts'
import { text } from './state.ts'
import {
  extractWhisperAssistantOutput,
  hasAsciiControl,
  isValidWhisperOutputText,
  normalizeSilentNoticePayload,
  pushBoundedWhisperLine,
  sliceRecentWhisperLines,
  type PetSilentNoticeOptions,
} from './store-text-helpers.ts'
import type { PetId, PetWhisperView } from './types.ts'
import { hasRecentWhisper, isRepeatedWhisper, parseWhisperOutput } from './whisper-output.ts'
export { PetChatStateTracker, type PetChatStateHost } from './store-chat-tracker.ts'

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
    const origin = (agent.session as { header?: { origin?: string } } | undefined)?.header?.origin
    if (agents?.get(agent.id) !== agent || origin === 'subagent' || agent.id !== agent.session.id) {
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
      ...pickDefined({ imageName }),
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
    const origin = (agent.session as { header?: { origin?: string } } | undefined)?.header?.origin
    return agents?.get(agent.id) === agent && origin !== 'subagent' && agent.id === agent.session.id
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
      ...pickDefined({ imageName: request.imageName }),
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
          ...pickDefined({
            noticeId: payload.noticeId,
            actions: payload.actions,
            priority: payload.priority,
            actionHint: payload.actionHint,
            imageName: payload.imageName,
            capsule: payload.capsule,
            walkTarget: payload.walkTarget,
          }),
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
            ...pickDefined({ noticeId: payload.noticeId }),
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
      const now = Date.now()
      if (event.data.reason.kind === 'completed' && inputs === 1 && matches && isValidWhisperOutputText(output)
        && request.expiresAt > now
        && runtime.generation === request.generation && runtime.ready && runtime.state.enabled && !runtime.writing) {
        if (request.timer !== undefined) { clearTimeout(request.timer); delete request.timer }
        const displayRetentionMs = Math.min(Math.max(1_000, request.expiresAt - now), 15_000)
        request.expiresAt = now + displayRetentionMs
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
        this.scheduleWhisperExpiry(runtime, request)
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
