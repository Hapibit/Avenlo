import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolDefinition, ToolExecutionResult } from '@deepseek-ai/dsh-tools'

/** Execute a single tool call through 0.4's `ctx.tools.execute({ calls })` batch API. */
export async function executeToolCall(
  ctx: Context,
  input: {
    readonly name: string
    readonly callId: string
    readonly arguments: unknown
    readonly agent?: Agent
    readonly signal?: AbortSignal
  },
): Promise<ToolExecutionResult> {
  const rawArgs = typeof input.arguments === 'string'
    ? input.arguments
    : JSON.stringify(input.arguments)
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: ToolCallId(input.callId),
      name: input.name,
      arguments: rawArgs,
    }],
    ...(input.agent === undefined ? {} : { agent: input.agent }),
    signal: input.signal ?? new AbortController().signal,
  })
  const first = batch.results[0]
  if (first === undefined) {
    throw new Error(`executeToolCall: no result returned for ${input.name}`)
  }
  return first.result
}

/** Create a root Agent with explicit `agentPreset` (`'chat'` by default for explain tests). */
export async function createPresetRootAgent(
  ctx: Context,
  id: string,
  options: {
    readonly cwd?: string
    readonly agentPreset?: string
    readonly provider?: string
    readonly model?: string
  } = {},
): Promise<AgentHandle> {
  return await ctx.agents.create({
    sessionId: SessionId(id),
    agentOptions: {
      provider: options.provider ?? 'mock',
      model: options.model ?? 'mock',
    },
    meta: {
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.agentPreset === undefined ? {} : { agentPreset: options.agentPreset }),
    },
  })
}

/** Tag a test-only tool definition with a static `readOnly: true` marker for `collectReadonlyTools`. */
export function markReadonlyTool<T extends ToolDefinition>(definition: T): T {
  return Object.assign(definition, { readOnly: true as const })
}
