/**
 * Transient/automatic whisper context builder & fallback streaming generator
 * extracted from `remote.ts`.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { debugPetOptionalError, type readCompanionAmbient, runPetLlmFallbackStream } from './ephemeral-chat.ts'
import { readAttentionArbiterPort, readVoicePresenceService } from './service-contracts.ts'

/**
 * Read whether the Host voice presence service currently reports an active voice call.
 * @param ctx - Host plugin context.
 * @param sessionId - Optional session identifier to scope the presence query.
 * @returns `true` when an active voice call is reported.
 */
export function hasActiveVoiceCall(ctx: Context, sessionId?: string): boolean {
  const voice = readVoicePresenceService(ctx)
  if (voice === undefined) return false
  try {
    const active: unknown = sessionId === undefined ? voice.hasActiveCall() : voice.hasActiveCall(sessionId)
    return active === true
  } catch (error: unknown) {
    if (error instanceof TypeError || error instanceof ReferenceError || error instanceof SyntaxError) {
      ctx.logger.warn('pet: unexpected voice-presence-active fault (%s)', `${error.name}: ${error.message}`)
      return false
    }
    debugPetOptionalError(ctx, 'voice-presence-active', error)
    return false
  }
}

/** 核验宿主 `AttentionArbiter` 当前是否处于禁止自动碎碎念的 `L0_CODING_FLOW` 或 `DND_OR_CALL` 状态。 */
export function hasBlockedAttentionFocus(ctx: Context): boolean {
  const arbiter = readAttentionArbiterPort(ctx)
  if (typeof arbiter?.getFocusLevel !== 'function') return false
  try {
    const level = arbiter.getFocusLevel()
    return level === 'L0_CODING_FLOW' || level === 'DND_OR_CALL'
  } catch (error: unknown) {
    debugPetOptionalError(ctx, 'attention-focus-level', error)
    return false
  }
}

/**
 * Check whether an Agent currently has queued next-turn or next-step inbox items.
 * @param agent - Target live root Agent.
 * @returns `true` if either inbox queue is non-empty.
 */
function hasPendingInbox(agent: Agent): boolean {
  return agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.length > 0
}

/**
 * Verify that an Agent remains idle, unqueued, and uncancelled for fallback whisper generation.
 * @param agent - Target live root Agent.
 * @param signal - Cancellation signal for the whisper request.
 * @returns `true` when fallback whisper streaming may proceed.
 */
export function fallbackStillEligible(agent: Agent, signal: AbortSignal): boolean {
  return !signal.aborted && agent.status === 'idle' && !hasPendingInbox(agent)
}

/**
 * Serialize bounded whisper grounding context (`<= 5000` UTF-8 bytes) by dropping optional fields when needed.
 * @param payload - Recent conversation slice, previous whispers, ambient status, and upcoming todos.
 * @returns Compact JSON string within the 5000-byte context budget.
 */
export function buildWhisperContextJson(payload: {
  recent: unknown
  previousWhisper: string | undefined
  recentWhispers: readonly string[]
  ambient?: ReturnType<typeof readCompanionAmbient>
  upcomingTodos?: { text: string; dueAt: number | null }[]
}): string {
  const optional: (readonly [string, unknown])[] = []
  if (payload.previousWhisper !== undefined) optional.push(['previousWhisper', payload.previousWhisper])
  if (payload.recentWhispers.length > 0) optional.push(['recentWhispers', payload.recentWhispers])
  if (payload.ambient !== undefined) optional.push(['ambient', payload.ambient])
  if (payload.upcomingTodos && payload.upcomingTodos.length > 0) optional.push(['upcomingTodos', payload.upcomingTodos])
  for (let keep = optional.length; keep >= 0; keep -= 1) {
    const candidate: Record<string, unknown> = { recent: payload.recent, ...Object.fromEntries(optional.slice(0, keep)) }
    const json = JSON.stringify(candidate)
    if (Buffer.byteLength(json) <= 5000) return json
  }
  throw new Error('pet: whisper context exceeds limit')
}

const WHISPER_SYSTEM_PROMPT = [
  '你是陪伴用户的桌宠搭子，一切以用户真实体验为准；ambient 仅代表你自己在虚拟小屋的模拟日常，绝不是用户正在做的事或双方共同经历，',
  '严禁混淆或编造未发生的共同活动。请只回复一句适合直接语音朗读的简短温暖纯口语（禁止括号动作描写、颜文字或 Markdown）；',
  '如果不适合打扰请只回复 [SKIP]。不要调用工具。',
].join('')

/** Build the explicit `system` prompt for 0.4 whisper calls, appending companion persona only when non-incognito. */
export function buildWhisperSystemPrompt(personaContext?: string): string {
  const trimmedPersona = personaContext?.trim()
  if (trimmedPersona === undefined || trimmedPersona.length === 0) return WHISPER_SYSTEM_PROMPT
  return `${WHISPER_SYSTEM_PROMPT}\n${trimmedPersona}`
}

/**
 * Generate a short whisper via the 0.4 `AuxiliaryModel` + `ctx.llm.prepareCall -> prepared.stream` pipeline.
 * @param ctx - Host Cordis context.
 * @param agent - Idle root Agent supplying model selection.
 * @param input - Serialized whisper context JSON from {@link buildWhisperContextJson}.
 * @param signal - Cancellation signal aborting the in-flight stream.
 * @param isAutomatic - Whether this call is an automatic background whisper subject to policy permits.
 * @param permitAlreadyAcquired - Whether the caller already holds a background permit reservation.
 * @param system - Optional explicit system prompt (defaults to {@link WHISPER_SYSTEM_PROMPT}).
 * @returns Generated whisper text or `{ kind: 'unavailable' }`.
 */
export async function generateFallbackStreamWhisper(
  ctx: Context,
  agent: Agent,
  input: string,
  signal: AbortSignal,
  isAutomatic = false,
  permitAlreadyAcquired = false,
  system = WHISPER_SYSTEM_PROMPT,
): Promise<{ kind: 'text'; text: string } | { kind: 'unavailable' }> {
  const stillEligible = (): boolean => (isAutomatic ? fallbackStillEligible(agent, signal) : !signal.aborted)
  if (!stillEligible()) return { kind: 'unavailable' }
  try {
    const res = await runPetLlmFallbackStream({
      ctx,
      agent,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: input }] }],
      budgets: [512, 1536],
      signal,
      shouldContinue: stillEligible,
      ...(isAutomatic
        ? {
          backgroundPermit: {
            kind: 'pet-whisper' as const,
            sessionId: String(agent.session.id),
            estimatedTokens: 512,
            ...(permitAlreadyAcquired ? { alreadyAcquired: true } : {}),
          },
        }
        : {}),
    })
    return res.text !== undefined ? { kind: 'text', text: res.text } : { kind: 'unavailable' }
  } catch {
    return { kind: 'unavailable' }
  }
}
