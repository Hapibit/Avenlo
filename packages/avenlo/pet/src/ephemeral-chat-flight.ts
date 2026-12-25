/**
 * Single-flight deduplication, caller-abort reference counting, prompt assembly,
 * and fallback execution coordinator for stateless desktop pet ephemeral chat turns.
 *
 * @module @deepseek-ai/dsh-avenlo-pet/src/ephemeral-chat-flight
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  buildEphemeralChatSystemPrompt,
  buildEphemeralChatUserContext,
  debugPetOptionalError,
  generateFallbackEphemeralChat,
  isAbortFailure,
  readCompanionAmbient,
  readCompanionLearningSignal,
  readCompanionPersonaParts,
  readMemoryDigestSummary,
  readPetSessionMemoryLens,
  recordOptionalEphemeralMemoryCue,
  sanitizeModelFailureReason,
  stripToolCallMarkup,
  trimBounded,
  type EphemeralChatHistoryTurn,
} from './ephemeral-chat.ts'
import type { ProactiveEngine } from './proactive-engine.ts'
import { fallbackStillEligible } from './remote-whisper.ts'
import { readCompanionService } from './service-contracts.ts'
import { lruSet, pickDefined } from './shared.ts'
import { text as validateText } from './state.ts'
import { extractPetChatReplyText, type PetStore } from './store.ts'
import type { TodoStore } from './todo-store.ts'
import type { PetId } from './types.ts'

/** Input request payload accepted by `PetUiRemote.sendEphemeralChat`. */
export interface EphemeralChatRequest {
  readonly petId?: string
  readonly text: string
  readonly requestId: string
  readonly sessionId?: string
  readonly synthetic?: boolean
  readonly displayUserText?: string
}

/** Terminal response payload returned by `PetUiRemote.sendEphemeralChat`. */
export interface EphemeralChatResult {
  ok: boolean
  reply?: string
  error?: string
}

/** Cached recent tactile or feeding interaction summary surfaced to ephemeral prompts. */
export interface RecentPetInteractionSnapshot {
  readonly kind: string
  readonly summary: string
  readonly at: number
}

/** Service-scoped dependencies injected into {@link EphemeralChatFlightCoordinator}. */
export interface EphemeralChatFlightDeps {
  readonly store: PetStore
  readonly todos: TodoStore
  readonly proactiveEngine?: ProactiveEngine | undefined
  readonly resolvePetId: (rawPetId?: string) => PetId
  readonly readRecentInteraction: (petKey: string) => RecentPetInteractionSnapshot | undefined
}

/** Per-invocation Cordis context bound to the active proxied `PetUiRemote` receiver. */
export interface EphemeralChatCallContext {
  readonly ctx: Context
  readonly readPosture: (sessionId?: string) => { silent: boolean; moodLabel?: string }
  readonly combineWithLifetime: (signal: AbortSignal) => AbortSignal
}

interface EphemeralChatIdentity {
  readonly text: string
  readonly petId: string | undefined
  readonly sessionId: string | undefined
  readonly synthetic: boolean
}

interface EphemeralChatFlightEntry {
  readonly identity: EphemeralChatIdentity
  readonly promise: Promise<EphemeralChatResult>
  readonly attachCaller: (signal: AbortSignal) => () => void
}

/** Neutralize newlines and spoofed speaker prefixes when flattening turns into a plain prompt buffer. */
function sanitizeFlatTranscriptText(text: string, petName: string): string {
  const escapedPet = petName.replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const speakerPrefixRe = new RegExp(`(?:^|\\s)(?:用户|助手|系统|User|Assistant|System${escapedPet ? `|${escapedPet}` : ''})\\s*[:：]`, 'giu')
  return text.replaceAll(/\r?\n/gu, ' ').replaceAll(speakerPrefixRe, ' ').replaceAll(/\s{2,}/gu, ' ').trim()
}

function sameEphemeralChatIdentity(left: EphemeralChatIdentity, right: EphemeralChatIdentity): boolean {
  return left.text === right.text
    && left.petId === right.petId
    && left.sessionId === right.sessionId
    && left.synthetic === right.synthetic
}

function awaitWithCallerAbort(
  entry: EphemeralChatFlightEntry,
  callerCombined: AbortSignal,
): Promise<EphemeralChatResult> {
  const detach = entry.attachCaller(callerCombined)
  if (callerCombined.aborted) {
    detach()
    return Promise.reject(callerCombined.reason instanceof Error ? callerCombined.reason : new Error('Aborted'))
  }
  return new Promise<EphemeralChatResult>((resolve, reject) => {
    const onAbort = (): void => {
      reject(callerCombined.reason instanceof Error ? callerCombined.reason : new Error('Aborted'))
    }
    callerCombined.addEventListener('abort', onAbort, { once: true })
    void entry.promise.then(
      (val) => { callerCombined.removeEventListener('abort', onAbort); detach(); resolve(val) },
      (err: unknown) => {
        callerCombined.removeEventListener('abort', onAbort); detach()
        reject(err instanceof Error ? err : new Error(String(err)))
      },
    )
  })
}

function recordOptionalOwnerChatPromise(
  ctx: Context,
  payload: {
    readonly sessionId: string
    readonly text: string
    readonly messageId: string
    readonly at: number
    readonly source: string
  },
  signal: AbortSignal,
): void {
  const companion = readCompanionService(ctx)
  if (typeof companion?.recordOwnerChatPromise !== 'function') return
  try {
    void Promise.resolve(companion.recordOwnerChatPromise(payload, signal)).catch((error: unknown) => {
      debugPetOptionalError(ctx, 'owner-chat-promise', error)
    })
  } catch (error: unknown) {
    debugPetOptionalError(ctx, 'owner-chat-promise', error)
  }
}

/** Maximum number of recent bubble exchanges retained per pet for short-term continuity. */
export const EPHEMERAL_HISTORY_MAX_TURNS = 4
/** Idle TTL (15 minutes) after which rolling pet bubble turns expire. */
export const EPHEMERAL_HISTORY_TTL_MS = 15 * 60_000
const MAX_EPHEMERAL_HISTORY_SCOPES = 64

/**
 * Coordinates single-flight idempotent execution, caller-abort reference counting,
 * KV-cache-friendly prompt splitting, bounded per-(pet, session) rolling short-term history,
 * and fallback generation for desktop pet ephemeral chat turns.
 */
export class EphemeralChatFlightCoordinator {
  private readonly results = new Map<string, {
    readonly identity: EphemeralChatIdentity
    readonly result: EphemeralChatResult
  }>()

  private readonly inFlight = new Map<string, EphemeralChatFlightEntry>()
  private readonly historyByPet = new Map<string, EphemeralChatHistoryTurn[]>()

  constructor(private readonly deps: EphemeralChatFlightDeps) {}

  /** Clear all in-memory rolling bubble history, cached replies, and in-flight references. */
  dispose(): void {
    this.historyByPet.clear()
    this.results.clear()
    this.inFlight.clear()
  }

  /** Clear cached rolling history and replies (e.g. on forget/revert without a tombstone query hook). */
  clearHistoryAndResults(): void {
    this.historyByPet.clear()
    this.results.clear()
  }

  /** Drop any cached ephemeral history turns or results matched by a memory tombstone predicate. */
  purgeTombstoned(isTombstoned: (text: string, sessionId?: string) => boolean): void {
    for (const [historyKey, turns] of [...this.historyByPet.entries()]) {
      const sepIdx = historyKey.indexOf('\0')
      const sid = sepIdx >= 0 ? (historyKey.slice(sepIdx + 1) || undefined) : undefined
      const kept = turns.filter(turn => !isTombstoned(turn.user, sid) && !isTombstoned(turn.assistant, sid))
      if (kept.length === 0) this.historyByPet.delete(historyKey)
      else if (kept.length !== turns.length) this.historyByPet.set(historyKey, kept)
    }
    for (const [requestId, entry] of [...this.results.entries()]) {
      const sid = entry.identity.sessionId?.trim() || undefined
      const reply = entry.result.reply
      if (isTombstoned(entry.identity.text, sid) || (reply !== undefined && isTombstoned(reply, sid))) {
        this.results.delete(requestId)
      }
    }
  }

  private readFreshHistory(historyKey: string, nowMs: number): readonly EphemeralChatHistoryTurn[] {
    const existing = this.historyByPet.get(historyKey)
    if (existing === undefined || existing.length === 0) return []
    const cutoff = nowMs - EPHEMERAL_HISTORY_TTL_MS
    const fresh = existing.filter(turn => turn.at >= cutoff && turn.at <= nowMs + 60_000)
    if (fresh.length === 0) {
      this.historyByPet.delete(historyKey)
      return []
    }
    if (fresh.length !== existing.length) {
      lruSet(this.historyByPet, historyKey, fresh, MAX_EPHEMERAL_HISTORY_SCOPES)
    }
    return fresh
  }

  private appendHistoryTurn(historyKey: string, turn: EphemeralChatHistoryTurn, nowMs: number): void {
    const fresh = [...this.readFreshHistory(historyKey, nowMs), turn]
    const bounded = fresh.length > EPHEMERAL_HISTORY_MAX_TURNS
      ? fresh.slice(fresh.length - EPHEMERAL_HISTORY_MAX_TURNS)
      : fresh
    lruSet(this.historyByPet, historyKey, bounded, MAX_EPHEMERAL_HISTORY_SCOPES)
  }

  /**
   * Execute or join an in-flight stateless ephemeral pet chat turn keyed by `request.requestId`.
   * @param request - Validated ephemeral chat payload with idempotency `requestId`.
   * @param callerCombined - Owner-authorized caller `AbortSignal` already combined with service lifetime.
   * @param call - Per-invocation Cordis context and owner-bound signal combiner from the active remote proxy.
   * @returns Concise pet reply text or a sanitized user-facing error payload.
   */
  async execute(
    request: EphemeralChatRequest,
    callerCombined: AbortSignal,
    call: EphemeralChatCallContext,
  ): Promise<EphemeralChatResult> {
    validateText(request.text, 4096)
    validateText(request.requestId)
    if (callerCombined.aborted) callerCombined.throwIfAborted()
    const lensAtEntry = readPetSessionMemoryLens(call.ctx, request.sessionId)
    const incognitoAtEntry = lensAtEntry === 'incognito'
    const identity: EphemeralChatIdentity = {
      text: request.text,
      petId: request.petId,
      sessionId: request.sessionId,
      synthetic: request.synthetic === true,
    }
    const cached = this.results.get(request.requestId)
    if (cached !== undefined) {
      if (!sameEphemeralChatIdentity(cached.identity, identity)) {
        throw new Error('pet: ephemeral chat request identity mismatch')
      }
      return cached.result
    }
    const existingFlight = this.inFlight.get(request.requestId)
    if (existingFlight !== undefined) {
      if (!sameEphemeralChatIdentity(existingFlight.identity, identity)) {
        throw new Error('pet: ephemeral chat request identity mismatch')
      }
      return awaitWithCallerAbort(existingFlight, callerCombined)
    }

    const sharedAbort = new AbortController()
    const combined = call.combineWithLifetime(sharedAbort.signal)
    let activeCallers = 0
    let settled = false
    const attachCaller = (callerSig: AbortSignal): (() => void) => {
      activeCallers += 1
      let released = false
      const release = (): void => {
        if (released) return
        released = true
        callerSig.removeEventListener('abort', onCallerAbort)
        if ((activeCallers = Math.max(0, activeCallers - 1)) === 0 && !settled) {
          sharedAbort.abort()
        }
      }
      const onCallerAbort = (): void => { release() }
      if (callerSig.aborted) release()
      else callerSig.addEventListener('abort', onCallerAbort, { once: true })
      return release
    }

    const runExecution = async (): Promise<EphemeralChatResult> => {
      const userText = request.text.trim()
      const targetId = this.deps.resolvePetId(request.petId)
      const petKey = String(targetId)
      const historyKey = `${petKey}\0${request.sessionId?.trim() ?? ''}`
      const view = this.deps.store.viewFor(targetId)
      const now = Date.now()
      const canUseHistoryAtEntry = lensAtEntry === 'full'
      if (request.synthetic !== true && userText.length > 0 && lensAtEntry === 'full') {
        recordOptionalOwnerChatPromise(call.ctx, {
          sessionId: request.sessionId || `avenlo-pet:${petKey}`,
          text: userText,
          messageId: request.requestId,
          at: now,
          source: 'pet_ephemeral_chat',
        }, combined)
      }

      const commitTurn = (replyText: string): EphemeralChatResult => {
        const recordedUserText = request.synthetic === true
          ? (request.displayUserText?.trim() || '（和桌宠互动了一下）')
          : userText
        const lensAtCommit = readPetSessionMemoryLens(call.ctx, request.sessionId)
        this.deps.proactiveEngine?.recordUserActivity()
        if (request.synthetic !== true && lensAtEntry === 'full' && lensAtCommit === 'full') {
          recordOptionalEphemeralMemoryCue(call.ctx, {
            petId: petKey,
            userText: recordedUserText,
            replyText,
            ...pickDefined({ sessionId: request.sessionId || undefined }),
            at: now,
          })
        }
        if (request.synthetic !== true && userText.length > 0 && canUseHistoryAtEntry && lensAtCommit === 'full') {
          this.appendHistoryTurn(historyKey, { user: userText, assistant: replyText, at: now }, now)
        }
        this.deps.store.publishChatReply({
          requestId: request.requestId,
          ...pickDefined({ sessionId: request.sessionId || undefined }),
          turn: 0,
          text: replyText,
        })
        const response: EphemeralChatResult = { ok: true, reply: replyText }
        lruSet(this.results, request.requestId, { identity, result: response }, 64)
        return response
      }

      const recentTurns = canUseHistoryAtEntry ? this.readFreshHistory(historyKey, now) : []
      const lastTurnAt = recentTurns.at(-1)?.at
      const posture = call.readPosture(request.sessionId)
      const personaParts = incognitoAtEntry ? undefined : readCompanionPersonaParts(call.ctx, request.sessionId, now)
      const ambient = incognitoAtEntry ? undefined : readCompanionAmbient(call.ctx, request.sessionId)
      const digest = lensAtEntry === 'full' ? readMemoryDigestSummary(call.ctx, now) : undefined
      const recentLearning = incognitoAtEntry ? undefined : readCompanionLearningSignal(call.ctx, request.sessionId, now)
      const interaction = incognitoAtEntry ? undefined : this.deps.readRecentInteraction(petKey)
      const recentTactile = interaction !== undefined && now - interaction.at <= 10 * 60_000 ? interaction.summary : undefined
      const upcomingTodos = lensAtEntry === 'full'
        ? this.deps.todos.cachedUpcoming(2).map(todo => todo.text).filter(Boolean)
        : []
      const volatilePersona = personaParts?.volatileContext && recentTactile
        ? personaParts.volatileContext.split('；').filter(part => !part.startsWith('近期桌宠余韵:')).join('；') || undefined
        : personaParts?.volatileContext
      const systemPrompt = buildEphemeralChatSystemPrompt({
        petName: view.profile.name,
        ...pickDefined({
          personaContext: personaParts?.staticContext,
          hasCustomStyle: personaParts?.hasCustomStyle,
        }),
      })
      const transientContext = buildEphemeralChatUserContext({
        nowMs: now,
        ...pickDefined({
          lastTurnAt,
          volatilePersona,
          moodLabel: posture.moodLabel,
          recentTactile,
          recentLearning,
          ambientSummary: ambient?.summary,
          duePromises: ambient?.duePromises,
          digest,
        }),
        upcomingTodos,
      })
      const trailingUserText = `${transientContext}\n${userText}`

      const ephemeralLines = [systemPrompt]
      for (const turn of recentTurns) {
        const safeUser = sanitizeFlatTranscriptText(turn.user, view.profile.name)
        const safeAssistant = sanitizeFlatTranscriptText(turn.assistant, view.profile.name)
        ephemeralLines.push(`用户：${safeUser}`, `${view.profile.name}：${safeAssistant}`)
      }
      const safeCurrentUser = sanitizeFlatTranscriptText(userText, view.profile.name)
      ephemeralLines.push(transientContext, `用户：${safeCurrentUser}`, `${view.profile.name}：`)
      const ephemeralPrompt = ephemeralLines.join('\n')
      const roots = call.ctx.get('agents')?.roots() ?? []
      const preferredAgent = (request.sessionId ? roots.find(agent => agent.session.id === request.sessionId) : undefined)
        ?? roots.find(agent => fallbackStillEligible(agent, combined))
        ?? roots[0]
      const cleanReply = (raw: string): string | undefined => extractPetChatReplyText(raw) ?? trimBounded(stripToolCallMarkup(raw), 140)

      let result: { kind: 'text'; text: string } | { kind: 'unavailable'; reason?: string } = { kind: 'unavailable' }
      let primaryErrorReason: string | undefined
      if (preferredAgent !== undefined && fallbackStillEligible(preferredAgent, combined)) {
        try {
          const ephemeralResult = await preferredAgent.tryGenerateEphemeral({
            prompt: ephemeralPrompt,
            includeSystemContext: false,
            signal: combined,
          })
          if (ephemeralResult.kind === 'text') {
            const cleanPrimary = cleanReply(ephemeralResult.text)
            if (cleanPrimary !== undefined) result = { kind: 'text', text: cleanPrimary }
          }
        } catch (error) {
          if (!isAbortFailure(error, combined)) {
            primaryErrorReason = sanitizeModelFailureReason(error instanceof Error ? error.message : String(error))
          }
        }
      }

      if (result.kind === 'unavailable') {
        result = await generateFallbackEphemeralChat(
          call.ctx,
          preferredAgent,
          systemPrompt,
          trailingUserText,
          combined,
          view.profile.name,
          recentTurns,
        )
        if (result.kind === 'unavailable' && result.reason === undefined && primaryErrorReason !== undefined) {
          result = { kind: 'unavailable', reason: primaryErrorReason }
        }
      }

      if (combined.aborted) combined.throwIfAborted()

      const concise = result.kind === 'text' ? cleanReply(result.text) : undefined
      if (concise === undefined || concise.length === 0) {
        return { ok: false, error: (result.kind === 'unavailable' && result.reason) || '当前暂时无法回应，请稍后再试试～' }
      }
      return commitTurn(concise)
    }

    const entry: EphemeralChatFlightEntry = {
      identity,
      promise: runExecution().finally(() => {
        settled = true
        if (this.inFlight.get(request.requestId) === entry) {
          this.inFlight.delete(request.requestId)
        }
      }),
      attachCaller,
    }
    this.inFlight.set(request.requestId, entry)
    return awaitWithCallerAbort(entry, callerCombined)
  }
}
