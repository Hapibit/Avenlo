import { vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent'
import { resolveRetryPolicy, type GenerateOptions, type StreamChunk, type ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { PeerId, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import type { MemoryUiRemote } from '../src/remote.ts'

/** Bind `avenloMemoryUi` to an authenticated owner invocation for in-process host tests. */
export function getOwnerMemoryUi(ctx: Context, signal?: AbortSignal): MemoryUiRemote {
  const effectiveSignal = signal ?? new AbortController().signal
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloMemory', method: 'owner', args: {} },
    service: 'avenloMemoryUi',
    peer: {
      id: 'memory-test-owner' as PeerId,
      ctx,
      principal: { kind: 'owner' },
      interactions: 'answer',
      signal: effectiveSignal,
      dispose: async () => {},
    },
    signal: effectiveSignal,
    uplink: <In>(): AsyncIterable<In> => ({
      [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
    }),
  }
  return ctx.extend({ invocation }).avenloMemoryUi
}

/** Create a root agent using the `chat` preset so all 10 memory tools mount cleanly. */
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

/** Normalized prompt/request metadata captured by {@link spyEphemeralLlm}. */
export interface CapturedEphemeralCall {
  readonly system: string | undefined
  readonly prompt: string
  readonly sessionId: SessionId | undefined
  readonly maxOutputTokens: number | undefined
  readonly signal: AbortSignal | undefined
  readonly request: GenerateOptions
}

function extractPromptText(request: GenerateOptions): string {
  return request.messages
    .map(message => message.content.map(block => (block.type === 'text' ? block.text : '')).join(''))
    .join('\n')
}

/**
 * Intercept `ctx.llm.prepareCall` for tests exercising `runBoundedEphemeralLlmCall`.
 * Returns a Vitest mock function called once per ephemeral stream with {@link CapturedEphemeralCall}.
 */
export function spyEphemeralLlm(
  ctx: Context,
  defaultHandler?: (call: CapturedEphemeralCall) => Promise<string> | string,
) {
  const handler = vi.fn(
    defaultHandler ?? (async () => '[]'),
  )
  vi.spyOn(ctx.llm, 'prepareCall').mockImplementation(async options => ({
    config: {
      provider: options.provider,
      model: options.model,
      ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
    },
    retryPolicy: resolveRetryPolicy(undefined, 'test'),
    adapterDefaults: {},
    stream: async function * (request: GenerateOptions): AsyncIterable<StreamChunk> {
      const text = await handler({
        system: request.system,
        prompt: extractPromptText(request),
        sessionId: request.sessionId,
        maxOutputTokens: request.maxTokens,
        signal: request.signal,
        request,
      })
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }))
  return handler
}
