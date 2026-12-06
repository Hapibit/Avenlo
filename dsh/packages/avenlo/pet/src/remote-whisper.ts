/**
 * Transient/automatic whisper context builder & fallback streaming generator
 * extracted from `remote.ts`.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { pickLowReasoningEffort, readCompanionAmbient, resolveModelSelection } from './ephemeral-chat.ts'

/**
 * Check whether an Agent currently has queued next-turn or next-step inbox items.
 * @param agent - Target live root Agent.
 * @returns `true` if either inbox queue is non-empty.
 */
export function hasPendingInbox(agent: Agent): boolean {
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
  const candidates: Array<Record<string, unknown>> = [
    {
      recent: payload.recent,
      ...(payload.previousWhisper === undefined ? {} : { previousWhisper: payload.previousWhisper }),
      ...(payload.recentWhispers.length > 0 ? { recentWhispers: payload.recentWhispers } : {}),
      ...(payload.ambient === undefined ? {} : { ambient: payload.ambient }),
      ...(payload.upcomingTodos && payload.upcomingTodos.length > 0 ? { upcomingTodos: payload.upcomingTodos } : {}),
    },
    {
      recent: payload.recent,
      ...(payload.previousWhisper === undefined ? {} : { previousWhisper: payload.previousWhisper }),
      ...(payload.recentWhispers.length > 0 ? { recentWhispers: payload.recentWhispers } : {}),
      ...(payload.ambient === undefined ? {} : { ambient: payload.ambient }),
    },
    {
      recent: payload.recent,
      ...(payload.previousWhisper === undefined ? {} : { previousWhisper: payload.previousWhisper }),
      ...(payload.recentWhispers.length > 0 ? { recentWhispers: payload.recentWhispers } : {}),
    },
    {
      recent: payload.recent,
      ...(payload.previousWhisper === undefined ? {} : { previousWhisper: payload.previousWhisper }),
    },
  ]
  for (const candidate of candidates) {
    const json = JSON.stringify(candidate)
    if (Buffer.byteLength(json) <= 5000) return json
  }
  throw new Error('pet: whisper context exceeds limit')
}

/**
 * Generate a short fallback whisper via `ctx.llm` when the Agent lacks a native ephemeral streaming hook.
 * @param ctx - Host Cordis context.
 * @param agent - Idle root Agent supplying model selection.
 * @param input - Serialized whisper context JSON from {@link buildWhisperContextJson}.
 * @param signal - Cancellation signal aborting the in-flight stream.
 * @returns Generated whisper text or `{ kind: 'unavailable' }`.
 */
export async function generateFallbackStreamWhisper(
  ctx: Context,
  agent: Agent,
  input: string,
  signal: AbortSignal,
): Promise<{ kind: 'text'; text: string } | { kind: 'unavailable' }> {
  if (!fallbackStillEligible(agent, signal)) return { kind: 'unavailable' }
  const llm = ctx.get('llm')
  if (llm === undefined) return { kind: 'unavailable' }
  const resolved = resolveModelSelection(ctx, agent)
  if (resolved === undefined) return { kind: 'unavailable' }
  try {
    const budgets = [512, 1536] as const
    for (const [attempt, budget] of budgets.entries()) {
      const prepared = await llm.prepareCall(
        { provider: resolved.provider, model: resolved.model, maxTokens: budget },
        signal,
        pickLowReasoningEffort,
      )
      if (prepared.streamEphemeral !== undefined || !fallbackStillEligible(agent, signal)) {
        return { kind: 'unavailable' }
      }
      let deltaText = ''
      let endedText = ''
      let finishedStop = false
      let hitMaxTokens = false
      for await (const chunk of prepared.stream({
        ...prepared.config,
        system: '你是陪伴用户的桌宠搭子，一切以用户真实体验为准；ambient 仅代表你自己在虚拟小屋的模拟日常，绝不是用户正在做的事或双方共同经历，严禁混淆或编造未发生的共同活动。请只回复一句适合直接语音朗读的简短温暖纯口语（禁止括号动作描写、颜文字或 Markdown）；如果不适合打扰请只回复 [SKIP]。不要调用工具。',
        messages: [{ role: 'user', content: [{ type: 'text', text: input }] }],
        signal,
      })) {
        if (!fallbackStillEligible(agent, signal)) return { kind: 'unavailable' }
        if (chunk.type === 'text-delta') deltaText += chunk.text
        else if (chunk.type === 'block-end' && chunk.block.type === 'text') endedText += chunk.block.text
        else if (chunk.type === 'finish') {
          finishedStop = chunk.reason.kind === 'stop'
          hitMaxTokens = chunk.reason.kind === 'max-tokens'
        }
      }
      const text = (deltaText.trim().length > 0 ? deltaText : endedText).trim()
      if (text.length > 0 && finishedStop) return { kind: 'text', text }
      if (hitMaxTokens && attempt + 1 < budgets.length && text.length === 0) continue
      return finishedStop && text.length > 0 ? { kind: 'text', text } : { kind: 'unavailable' }
    }
    return { kind: 'unavailable' }
  } catch {
    return { kind: 'unavailable' }
  }
}
