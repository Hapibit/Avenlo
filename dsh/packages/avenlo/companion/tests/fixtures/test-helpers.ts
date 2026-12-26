import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { ToolExecutionInput, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'

/** Create a root agent using the `chat` preset so companion tools and prompt contexts mount cleanly. */
export async function createChatRootAgent(
  ctx: Context,
  sessionId: SessionId,
  agentOptions: AgentOptions = { provider: 'mock', model: 'mock' },
  meta?: Pick<SessionHeader, 'cwd'>,
): Promise<Agent> {
  const handle = await ctx.agents.create({
    sessionId,
    agentOptions,
    meta: { agentPreset: 'chat', ...meta },
  })
  return handle.agent
}

/** Execute a single tool call through the 0.4 `ctx.tools.execute` batch API and return its `ToolExecutionResult`. */
export async function executeSingleTool(
  ctx: Context,
  input: {
    readonly name: string
    readonly arguments: object
    readonly agent?: Agent
    readonly callId: ToolCallId
    readonly signal: AbortSignal
  },
): Promise<ToolExecutionResult> {
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: input.callId,
      name: input.name,
      arguments: JSON.stringify(input.arguments),
    }],
    ...(input.agent === undefined ? {} : { agent: input.agent }),
    signal: input.signal,
  })
  const outcome = batch.results[0]
  if (outcome === undefined) {
    throw new Error(`executeSingleTool: missing batch outcome for ${input.name}`)
  }
  return outcome.result
}

/** Execute one tool call (including nested/rootCallId calls) through the 0.4 `ToolExecutionPipeline`. */
export async function executeToolViaPipeline(
  ctx: Context,
  input: ToolExecutionInput,
): Promise<ToolExecutionResult> {
  const pipeline = new ToolExecutionPipeline(ctx, { get: (name, scope) => ctx.tools.get(name, scope) })
  const prepared = await pipeline.prepare(input)
  if (prepared.kind !== 'dispatch') return pipeline.complete(prepared.exec, prepared)
  const dispatched = await pipeline.dispatch(prepared.exec)
  return pipeline.complete(prepared.exec, dispatched)
}
