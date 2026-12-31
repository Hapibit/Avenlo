import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmCallControls, StreamChunk } from '@deepseek-ai/dsh-llm'
import { buildSessionHeader, SessionId, type Session } from '@deepseek-ai/dsh-session'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'

export type MockEphemeralReply =
  | string
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'unavailable' }

export interface MockEphemeralCallInput {
  readonly prompt: string
  readonly system?: string | undefined
  readonly signal: AbortSignal
  readonly request: GenerateOptions
}

function extractPromptText(request: GenerateOptions): string {
  const parts: string[] = []
  for (const message of request.messages ?? []) {
    if (message.role !== 'user') continue
    for (const block of message.content) {
      if (block.type === 'text') parts.push(block.text)
    }
  }
  return parts.join('\n')
}

async function* streamMockReply(
  reply: MockEphemeralReply,
): AsyncIterable<StreamChunk> {
  if (typeof reply !== 'string' && reply.kind === 'unavailable') {
    yield { type: 'finish', reason: { kind: 'stop' } }
    return
  }
  const text = typeof reply === 'string' ? reply : reply.text
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

type MockAuxRoute = { readonly provider: string; readonly model: string }
type MockAuxPrimary = MockAuxRoute | (() => MockAuxRoute | undefined | Promise<MockAuxRoute | undefined>) | undefined

/**
 * Install a mock `auxiliaryModel` service on `ctx` matching `AuxiliaryModel.bindSlot`'s contract
 * for tests that exercise happy-path pet background/ephemeral LLM flows.
 */
export function installMockPetAuxiliaryModel(
  ctx: Context,
  options?: {
    readonly provider?: string
    readonly model?: string
    readonly select?: (
      descriptor: unknown,
      warn: unknown,
      primary: MockAuxPrimary,
      signal: AbortSignal | undefined,
      resolveOptions: { readonly allowPrimaryFallback?: boolean } | undefined,
    ) => Promise<{
      readonly route: MockAuxRoute
      readonly configure: (controls: LlmCallControls, modelInfo?: unknown) => LlmCallControls
    }>
  },
): void {
  if (ctx.get('auxiliaryModel') !== undefined) return
  const tasks = new Map<string, object[]>()
  const fallbackRoute: MockAuxRoute | undefined = options?.provider !== undefined && options?.model !== undefined
    ? { provider: options.provider, model: options.model }
    : undefined
  ctx.reflect.provide('auxiliaryModel', {
    tasks,
    preferences: new Map<string, () => object>(),
    checkDeclaration: () => {},
    register: (descriptor: { readonly id: string }) => {
      const list = tasks.get(descriptor.id) ?? []
      list.push(descriptor)
      tasks.set(descriptor.id, list)
      return () => {
        const current = tasks.get(descriptor.id)
        if (current !== undefined) tasks.set(descriptor.id, current.filter(item => item !== descriptor))
      }
    },
    select: options?.select ?? (async (_descriptor: unknown, _warn: unknown, primary: MockAuxPrimary) => {
      const raw: MockAuxRoute | undefined = typeof primary === 'function' ? await primary() : primary
      const candidate = raw !== undefined ? { provider: raw.provider, model: raw.model } : fallbackRoute
      if (candidate === undefined) {
        throw Object.assign(new Error('No auxiliary model available'), { code: 'AUXILIARY_MODEL_UNAVAILABLE' })
      }
      return { route: candidate, configure: (controls: LlmCallControls) => controls }
    }),
  })
}

/**
 * Install a 0.4 `llm.prepareCall -> prepared.stream` mock and default model selection on `ctx`.
 */
export function installMockPetLlm(
  ctx: Context,
  handler: (input: MockEphemeralCallInput) => Promise<MockEphemeralReply> | MockEphemeralReply,
  options?: { readonly provider?: string; readonly model?: string },
): void {
  const provider = options?.provider ?? 'mock'
  const model = options?.model ?? 'mock-chat'
  const runStream = async function* (request: GenerateOptions): AsyncIterable<StreamChunk> {
    const signal = request.signal ?? new AbortController().signal
    const prompt = extractPromptText(request)
    const reply = await handler({
      prompt,
      system: typeof request.system === 'string' ? request.system : undefined,
      signal,
      request,
    })
    yield* streamMockReply(reply)
  }
  ctx.reflect.provide('agentDefaultModel', {
    currentSelection: () => ({ provider, model }),
  })
  installMockPetAuxiliaryModel(ctx, { provider, model })
  ctx.reflect.provide('llm', {
    prepareCall: async (
      config: { readonly provider: string; readonly model: string; readonly maxTokens?: number },
      _signal?: AbortSignal,
      configure?: (controls: LlmCallControls, modelInfo?: unknown) => LlmCallControls,
    ) => {
      const modelInfo = { provider: config.provider, model: config.model }
      const next = configure ? configure(config, modelInfo) : config
      return {
        config: next,
        stream: (req: GenerateOptions) => runStream(req),
      }
    },
    stream: (req: GenerateOptions) => runStream(req),
  })
}

/**
 * Create a lightweight fake root `Agent` backed by a 0.4 `Context` with `llm.prepareCall -> prepared.stream`.
 */
export function createMockPetAgent(params: {
  readonly sessionId: SessionId | string
  readonly status?: 'idle' | 'running'
  readonly handler: (input: MockEphemeralCallInput) => Promise<MockEphemeralReply> | MockEphemeralReply
  readonly ctx?: Context
  readonly provider?: string
  readonly model?: string
  readonly extra?: Record<string, unknown>
}): Agent {
  const ctx = params.ctx ?? new Context()
  const provider = params.provider ?? 'mock'
  const model = params.model ?? 'mock-chat'
  installMockPetLlm(ctx, params.handler, { provider, model })
  const sessionId = typeof params.sessionId === 'string' ? SessionId(params.sessionId) : params.sessionId
  const sessionPartial: Pick<Session, 'id' | 'header'> = {
    id: sessionId,
    header: buildSessionHeader(sessionId, { agentPreset: 'chat' }),
  }
  const agentPartial: Partial<Agent> = {
    id: sessionId,
    ctx,
    status: params.status ?? 'idle',
    session: sessionPartial as Session,
    inbox: {
      nextTurn: [],
      nextStep: [],
      clear: () => {},
      append: () => {},
      prepend: () => {},
      replace: () => false,
      remove: () => false,
      splice: () => [],
    },
    options: { provider, model },
    ...(params.extra ?? {}),
  }
  return agentPartial as Agent
}

/** Execute a single tool call through 0.4's `ctx.tools.execute({ calls })` batch API. */
export async function executePetToolCall(
  ctx: Context,
  input: {
    readonly name: string
    readonly arguments: object | string
    readonly agent?: Agent
    readonly callId: string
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
    throw new Error(`executePetToolCall: no result returned for ${input.name}`)
  }
  return first.result
}
